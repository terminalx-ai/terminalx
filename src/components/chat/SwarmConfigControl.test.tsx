import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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
vi.mock("@/lib/models", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/models")>();
  return {
    ...actual,
    useModels: (harness?: string) => {
      const list = [
        { id: "claude-sonnet-4-6", label: "Sonnet 4.6", harness: "claude", efforts: ["low", "medium", "high", "xhigh"], defaultEffort: "high", acceptsImages: true, isDefault: true, upgrade: null, description: null },
        { id: "gpt-5.4", label: "GPT-5.4", harness: "codex", efforts: ["low", "medium", "high"], defaultEffort: "medium", acceptsImages: true, isDefault: true, upgrade: null, description: null },
      ];
      return harness ? list.filter((m) => m.harness === harness) : list;
    },
    refreshModels: vi.fn(async () => {}),
  };
});
vi.mock("@/lib/sessions", () => ({
  useSessionStore: () => ({
    harnesses: [
      { id: "claude", name: "Claude Code", binary: "claude", available: true, installHint: "", installUrl: "", caps: { images: true, steer: true, permissionModes: true, effort: true, slashCommands: true, atMentions: true, fork: true, resume: true } },
      { id: "codex", name: "Codex", binary: "codex", available: true, installHint: "", installUrl: "", caps: { images: true, steer: true, permissionModes: true, effort: true, slashCommands: true, atMentions: true, fork: true, resume: true } },
    ],
  }),
}));
vi.mock("@/lib/machineConnections", () => ({
  useMachineConnections: () => ({
    machines: [{ machineId: "studio-1", name: "Mac Studio" }],
    states: { "studio-1": { state: "direct" } },
  }),
}));
vi.mock("@/lib/cloudCatalog", () => ({
  useCloudCatalog: () => ({
    orgs: {
      "org-1": {
        workspaces: [{ workspace: { id: "vm-9", orgId: "org-1", name: "EU Cloud VM", state: "running" } }],
      },
    },
  }),
}));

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

  it("uses ModelSelectionDialog for coordinator/worker models and structured Target Device picker", async () => {
    render(<SwarmConfigControl scopeKey="session:test-3" projectPath="/repos/app" />);
    fireEvent.click(screen.getByTestId("swarm-config-trigger"));

    const coordPicker = await screen.findByTestId("swarm-config-coordinator-model");
    fireEvent.click(coordPicker);
    const coordDialog = screen.getByTestId("swarm-config-coordinator-model-dialog");
    fireEvent.click(within(coordDialog).getByTestId("swarm-config-coordinator-model-model-claude-sonnet-4-6"));
    fireEvent.click(within(coordDialog).getByTestId("swarm-config-coordinator-model-effort-xhigh"));
    fireEvent.click(within(coordDialog).getByTestId("swarm-config-coordinator-model-apply"));

    expect(getSwarmStickyConfig("session:test-3")).toMatchObject({
      coordinatorAgent: "claude",
      coordinatorModel: "claude-sonnet-4-6",
      coordinatorEffort: "xhigh",
    });

    const targetSelect = screen.getByTestId("swarm-config-target") as HTMLSelectElement;
    expect(Array.from(targetSelect.options, (o) => o.value)).toEqual([
      "local",
      "auto",
      "machine:studio-1",
      "cloud:org-1:vm-9",
    ]);
    fireEvent.change(targetSelect, { target: { value: "auto" } });
    expect(getSwarmStickyConfig("session:test-3").machineTarget).toEqual({
      kind: "auto",
      hostId: "auto",
    });

    fireEvent.click(screen.getByRole("button", { name: "Save project default" }));
    await waitFor(() => expect(screen.getByText("Saved as project default.")).toBeTruthy());
    expect((stored.projects as Record<string, Record<string, unknown>>)["/repos/app"]).toMatchObject({
      swarmCoordinatorAgent: "claude",
      swarmCoordinatorModel: "claude-sonnet-4-6",
      swarmCoordinatorEffort: "xhigh",
      swarmDefaultTarget: "auto",
    });
  });

  it("hides fallback notice and syncs sticky config via swarm/1 RPC when remote runtime advertises swarm/1", async () => {
    const getSwarmSticky = vi.fn(async () => ({ scopeKey: "remote-sess-1", config: { enabled: true, workers: 3 } }));
    const setSwarmSticky = vi.fn(async (params: { scopeKey?: string; config?: Record<string, unknown> }) => ({
      scopeKey: params.scopeKey ?? "remote-sess-1",
      config: { enabled: false, workers: 3, ...(params.config ?? {}) },
    }));
    const remoteClient = {
      hasCapability: (cap: string) => cap === "swarm/1",
      listSwarms: vi.fn(async () => []),
      getSwarmSnapshot: vi.fn(),
      createSwarm: vi.fn(),
      postSwarmMessage: vi.fn(),
      addSwarmWorker: vi.fn(),
      killSwarmWorker: vi.fn(),
      onSwarmEvent: vi.fn(() => () => {}),
      getSwarmSticky,
      setSwarmSticky,
    };

    render(
      <SwarmConfigControl
        scopeKey="remote-sess-1"
        remote
        remoteTarget={remoteClient}
      />,
    );
    await waitFor(() => expect(getSwarmSticky).toHaveBeenCalledWith({ scopeKey: "remote-sess-1" }));

    fireEvent.click(screen.getByTestId("swarm-config-trigger"));
    const toggle = await screen.findByTestId("swarm-config-enabled-switch");
    expect(screen.queryByTestId("swarm-config-remote-fallback-notice")).toBeNull();
    expect(screen.queryByText(/Local PC sessions/i)).toBeNull();

    fireEvent.click(toggle);
    await waitFor(() =>
      expect(setSwarmSticky).toHaveBeenCalledWith({
        scopeKey: "remote-sess-1",
        config: { enabled: false },
      }),
    );
  });

  it("shows graceful fallback notice when an older remote runtime does not advertise swarm/1", async () => {
    const setSwarmSticky = vi.fn();
    const olderRemoteClient = {
      hasCapability: () => false,
      listSwarms: vi.fn(async () => []),
      getSwarmSnapshot: vi.fn(),
      createSwarm: vi.fn(),
      postSwarmMessage: vi.fn(),
      addSwarmWorker: vi.fn(),
      killSwarmWorker: vi.fn(),
      onSwarmEvent: vi.fn(() => () => {}),
      getSwarmSticky: vi.fn(),
      setSwarmSticky,
    };

    render(
      <SwarmConfigControl
        scopeKey="remote-old-1"
        remote
        remoteTarget={olderRemoteClient}
      />,
    );

    fireEvent.click(screen.getByTestId("swarm-config-trigger"));
    expect(await screen.findByTestId("swarm-config-remote-fallback-notice")).toBeTruthy();
    expect(setSwarmSticky).not.toHaveBeenCalled();
  });
});
