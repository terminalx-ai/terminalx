import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { invoke, openSettingRow } = vi.hoisted(() => ({
  invoke: vi.fn(),
  openSettingRow: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@/components/ui/tooltip", () => ({
  TooltipProvider: ({ children }: { children: import("react").ReactNode }) => children,
  WithTooltip: ({ children }: { children: import("react").ReactNode }) => children,
}));
vi.mock("@/lib/settingsLinks", async () => {
  const actual = await vi.importActual<typeof import("@/lib/settingsLinks")>("@/lib/settingsLinks");
  return { ...actual, openSettingRow };
});

import { SwarmConfigControl } from "./SwarmConfigControl";
import {
  clearAllSwarmStickyConfigs,
  clearCachedOrchestratorSettings,
  getSwarmStickyConfig,
} from "@/lib/swarmConfig";

function makeOrchSettings(overrides: Record<string, unknown> = {}) {
  return {
    requireApproval: true,
    workersPerRun: 3,
    workersAtOnce: 4,
    pieceLimit: 10,
    workerMode: "bypassPermissions",
    triesPerPiece: 2,
    leadTakesOver: true,
    budgetDollars: null,
    budgetPoints: null,
    windowCeiling: 80,
    stallMinutes: 10,
    effortCeiling: "high",
    reviewDiffLines: 400,
    swarmEnabledByDefault: false,
    swarmDefaultWorkers: null,
    swarmCoordinatorModel: null,
    swarmWorkerModel: null,
    swarmWorkspaceMode: "inherit",
    swarmMaxMembers: 6,
    projects: {},
    routing: { claude: [], codex: [] },
    ...overrides,
  };
}

describe("SwarmConfigControl", () => {
  let stored = makeOrchSettings();

  beforeEach(() => {
    stored = makeOrchSettings();
    clearAllSwarmStickyConfigs();
    clearCachedOrchestratorSettings();
    openSettingRow.mockReset();
    invoke.mockImplementation(async (cmd: string, args?: { patch?: Record<string, unknown> }) => {
      if (cmd === "orchestrator_settings") return stored;
      if (cmd === "set_orchestrator_settings") {
        const patch = args?.patch ?? {};
        if (typeof patch.project === "string") {
          const prev = (stored.projects as Record<string, Record<string, unknown>>)[patch.project] ?? {};
          const nextProj = { ...prev };
          for (const [k, v] of Object.entries(patch)) {
            if (k === "project") continue;
            if (v === null) delete nextProj[k];
            else nextProj[k] = v;
          }
          stored = {
            ...stored,
            projects: {
              ...(stored.projects as Record<string, unknown>),
              [patch.project]: nextProj,
            },
          };
        } else {
          const next = { ...stored } as Record<string, unknown>;
          for (const [k, v] of Object.entries(patch)) next[k] = v;
          stored = next as typeof stored;
        }
        return stored;
      }
      return null;
    });
  });

  afterEach(() => {
    cleanup();
    clearAllSwarmStickyConfigs();
    clearCachedOrchestratorSettings();
  });

  it("focuses the main Swarm toggle instead of Close when opened and uses clear scope wording", async () => {
    render(<SwarmConfigControl scopeKey="session:test-1" projectPath="/repos/app" />);
    fireEvent.click(screen.getByTestId("swarm-config-trigger"));

    const toggle = await screen.findByTestId("swarm-config-enabled-switch");
    await waitFor(() => expect(document.activeElement).toBe(toggle));
    await waitFor(() => expect(screen.getByText("Global default (off)")).toBeTruthy());

    fireEvent.click(toggle);
    expect(screen.getByText("On for this session")).toBeTruthy();

    fireEvent.click(toggle);
    expect(screen.getByText("Off for this session")).toBeTruthy();
  });

  it("promotes session overrides cleanly when Save project default is clicked and links to Swarm settings", async () => {
    render(<SwarmConfigControl scopeKey="session:test-2" projectPath="/repos/app" />);
    fireEvent.click(screen.getByTestId("swarm-config-trigger"));

    const toggle = await screen.findByTestId("swarm-config-enabled-switch");
    fireEvent.click(toggle);
    expect(getSwarmStickyConfig("session:test-2").enabled).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Save project default" }));

    await waitFor(() => expect(screen.getByText("Saved as project default.")).toBeTruthy());
    expect((stored.projects as Record<string, Record<string, unknown>>)["/repos/app"]).toEqual({
      swarmEnabledByDefault: true,
    });
    expect(getSwarmStickyConfig("session:test-2")).toEqual({});
    expect(screen.getByText("Project default (on)")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Reset" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "All settings" }));
    expect(openSettingRow).toHaveBeenCalledWith("swarm.enabledByDefault");
  });
});
