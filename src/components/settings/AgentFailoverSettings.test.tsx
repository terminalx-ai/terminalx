import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentFailoverLogEntry, AgentFailoverSettings as FailoverConfig, AgentSettings } from "@/lib/api";

const mocks = vi.hoisted(() => ({
  get: vi.fn<() => Promise<AgentSettings>>(),
  setFailover: vi.fn<(failover: FailoverConfig) => Promise<AgentSettings>>(),
  failoverLog: vi.fn<() => Promise<AgentFailoverLogEntry[]>>(),
}));

vi.mock("@/lib/api", async () => {
  const actual = await vi.importActual<typeof import("@/lib/api")>("@/lib/api");
  return {
    ...actual,
    agentSettings: {
      ...actual.agentSettings,
      get: mocks.get,
      setFailover: mocks.setFailover,
      failoverLog: mocks.failoverLog,
    },
  };
});

vi.mock("@/lib/sessions", () => ({
  useSessionStore: () => ({
    harnesses: [
      { id: "claude", name: "Claude Code", available: true },
      { id: "codex", name: "Codex", available: true },
      { id: "opencode", name: "OpenCode", available: true },
      { id: "gemini", name: "Gemini CLI", available: false },
    ],
  }),
}));

vi.mock("@/lib/settingsFile", () => ({
  useSettingsFile: () => ({ revision: 1 }),
}));

vi.mock("@/lib/models", async () => {
  const actual = await vi.importActual<typeof import("@/lib/models")>("@/lib/models");
  return {
    ...actual,
    refreshModels: vi.fn(async () => undefined),
    useModels: () => [
      { id: "claude-opus-4-6", label: "Claude Opus 4.6", harness: "claude", efforts: ["low", "medium", "high"], defaultEffort: "high" },
      { id: "gpt-5.4", label: "GPT-5.4", harness: "codex", efforts: ["low", "medium", "high"], defaultEffort: "medium" },
      { id: "ollama/qwen2.5-coder", label: "Qwen 2.5 Coder (Ollama)", harness: "opencode", efforts: [], defaultEffort: null },
    ],
  };
});

import { AgentFailoverSettings, failoverLogLine, moveTarget, seedChainFromHarnesses } from "./AgentFailoverSettings";

function baseSettings(failover?: Partial<FailoverConfig>): AgentSettings {
  return {
    readOnlyCommands: true,
    idleStopMinutes: 60,
    failover: {
      enabled: false,
      chain: [],
      contextMode: "full",
      notify: true,
      maxHops: 4,
      ...failover,
    },
  };
}

describe("AgentFailoverSettings", () => {
  beforeEach(() => {
    mocks.get.mockReset();
    mocks.setFailover.mockReset();
    mocks.failoverLog.mockReset();
    mocks.failoverLog.mockResolvedValue([]);
  });

  afterEach(cleanup);

  it("auto-seeds fallback chain from available harnesses when enabled with an empty chain", async () => {
    mocks.get.mockResolvedValue(baseSettings({ enabled: false, chain: [] }));
    mocks.setFailover.mockImplementation(async (failover) => baseSettings(failover));

    render(<AgentFailoverSettings />);
    const toggle = (await screen.findByRole("switch", { name: "Switch agent when one runs out" })) as HTMLButtonElement;
    await waitFor(() => expect(toggle.disabled).toBe(false));

    fireEvent.click(toggle);

    await waitFor(() =>
      expect(mocks.setFailover).toHaveBeenCalledWith({
        enabled: true,
        chain: [
          { harness: "claude", model: "" },
          { harness: "codex", model: "" },
          { harness: "opencode", model: "" },
        ],
        contextMode: "full",
        notify: true,
        maxHops: 4,
      }),
    );
  });

  it("reorders fallback targets and saves updated priority", async () => {
    mocks.get.mockResolvedValue(
      baseSettings({
        enabled: true,
        chain: [
          { harness: "claude", model: "" },
          { harness: "codex", model: "gpt-5.4" },
          { harness: "opencode", model: "ollama/qwen2.5-coder" },
        ],
      }),
    );
    mocks.setFailover.mockImplementation(async (failover) => baseSettings(failover));

    render(<AgentFailoverSettings />);
    const moveCodexUp = await screen.findByRole("button", { name: "Move Codex up" });
    fireEvent.click(moveCodexUp);

    await waitFor(() =>
      expect(mocks.setFailover).toHaveBeenCalledWith(
        expect.objectContaining({
          chain: [
            { harness: "codex", model: "gpt-5.4", effort: null },
            { harness: "claude", model: "", effort: null },
            { harness: "opencode", model: "ollama/qwen2.5-coder", effort: null },
          ],
        }),
      ),
    );
  });

  it("renders failover history entries newest first", async () => {
    mocks.get.mockResolvedValue(
      baseSettings({
        enabled: true,
        chain: [{ harness: "claude", model: "" }, { harness: "codex", model: "" }],
      }),
    );
    mocks.failoverLog.mockResolvedValue([
      {
        at: Date.now(),
        sessionId: "sess-1",
        fromTabId: "tab-1",
        toTabId: "tab-2",
        title: "Refactor auth",
        fromHarness: "claude",
        fromLabel: "Claude Code",
        toHarness: "codex",
        toLabel: "Codex",
        outcome: "switched",
        reason: "Claude Code hit its usage limit",
      },
    ]);

    render(<AgentFailoverSettings />);
    expect(await screen.findByText("Switched · Claude Code → Codex")).toBeTruthy();
    expect(screen.getByText(/Refactor auth · Claude Code hit its usage limit/)).toBeTruthy();
  });

  it("lets the user pick a failover model and reasoning effort per fallback agent", async () => {
    mocks.get.mockResolvedValue(
      baseSettings({
        enabled: true,
        chain: [
          { harness: "claude", model: "" },
          { harness: "codex", model: "" },
        ],
      }),
    );
    mocks.setFailover.mockImplementation(async (failover) => baseSettings(failover));

    render(<AgentFailoverSettings />);
    const codexModel = await screen.findByLabelText("Model for Codex");
    fireEvent.change(codexModel, { target: { value: "gpt-5.4" } });

    await waitFor(() =>
      expect(mocks.setFailover).toHaveBeenCalledWith(
        expect.objectContaining({
          chain: [
            { harness: "claude", model: "", effort: null },
            { harness: "codex", model: "gpt-5.4", effort: null },
          ],
        }),
      ),
    );
  });

  it("switches Add agent off, and says why, while the chosen agent is already in the list", async () => {
    mocks.get.mockResolvedValue(
      baseSettings({
        enabled: true,
        chain: [
          { harness: "claude", model: "" },
          { harness: "codex", model: "" },
        ],
      }),
    );
    mocks.setFailover.mockImplementation(async (failover) => baseSettings(failover));

    render(<AgentFailoverSettings />);
    const add = (await screen.findByRole("button", { name: "Add agent" })) as HTMLButtonElement;
    const pick = screen.getByLabelText("Fallback agent to add") as HTMLSelectElement;
    await waitFor(() => expect(pick.value).toBe("opencode"));
    expect(add.disabled).toBe(false);
    expect(screen.queryByText(/is already in the list/)).toBeNull();

    fireEvent.click(add);
    await waitFor(() => expect(screen.getByText(/^OpenCode is already in the list\./)).toBeTruthy());
    expect(add.disabled).toBe(true);
    expect(document.getElementById(add.getAttribute("aria-describedby")!)?.textContent).toMatch(/^OpenCode is already in the list/);

    // With a model of its own there, the same agent can be added once more.
    fireEvent.change(pick, { target: { value: "codex" } });
    expect(screen.getByText(/^Codex is already in the list\./)).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Model for Codex"), { target: { value: "gpt-5.4" } });
    await waitFor(() => expect(mocks.setFailover).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(pick.disabled).toBe(false));
    fireEvent.change(pick, { target: { value: "codex" } });
    await waitFor(() => expect(add.disabled).toBe(false));
    expect(screen.queryByText(/is already in the list/)).toBeNull();
  });

  it("pure helpers handle ordering and formatting cleanly", () => {
    expect(moveTarget(["a", "b", "c"], 1, -1)).toEqual(["b", "a", "c"]);
    expect(moveTarget(["a", "b", "c"], 0, -1)).toEqual(["a", "b", "c"]);
    expect(
      seedChainFromHarnesses([
        { id: "opencode", name: "OpenCode", available: true },
        { id: "gemini", name: "Gemini CLI", available: false },
        { id: "claude", name: "Claude Code", available: true },
        { id: "codex", name: "Codex", available: true },
      ]),
    ).toEqual([
      { harness: "claude", model: "" },
      { harness: "codex", model: "" },
      { harness: "opencode", model: "" },
    ]);
    expect(
      failoverLogLine({
        at: 1,
        sessionId: "s",
        fromTabId: "t1",
        fromHarness: "claude",
        fromLabel: "Claude Code",
        toHarness: "codex",
        toLabel: "Codex",
        outcome: "switched",
        reason: "limit",
      }),
    ).toBe("Switched · Claude Code → Codex");
  });
});
