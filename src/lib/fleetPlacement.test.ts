import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceRpcClient } from "@terminalx/portable/workspace";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  runtimeResources: vi.fn(),
  getMachineConnections: vi.fn(),
  getMachineCatalog: vi.fn(),
  getCloudCatalog: vi.fn(),
  connectedCloudClient: vi.fn(),
  getSessionStore: vi.fn(),
}));

vi.mock("@/lib/api", () => ({
  invoke: mocks.invoke,
}));

vi.mock("@terminalx/portable/workspaceGit", () => ({
  runtimeResources: mocks.runtimeResources,
}));

vi.mock("@/lib/machineConnections", () => ({
  getMachineConnections: mocks.getMachineConnections,
}));

vi.mock("@/lib/machineCatalog", () => ({
  getMachineCatalog: mocks.getMachineCatalog,
}));

vi.mock("@/lib/cloudCatalog", () => ({
  getCloudCatalog: mocks.getCloudCatalog,
}));

vi.mock("@/lib/cloudConnections", () => ({
  connectedCloudClient: mocks.connectedCloudClient,
}));

vi.mock("@/lib/sessions", () => ({
  getSessionStore: mocks.getSessionStore,
}));

import {
  FLEET_ROUTE_BONUS,
  fetchFleetPlacementPreview,
  formatResourceSummary,
  formatRouteLabel,
  scoreFleetCandidates,
  type FleetHostCandidateInput,
} from "./fleetPlacement";

const GIB = 1024 * 1024 * 1024;
const NOW = 1_700_000_000_000;

function candidate(patch: Partial<FleetHostCandidateInput> = {}): FleetHostCandidateInput {
  return {
    hostId: "host-a",
    targetToken: "machine:host-a",
    kind: "machine",
    label: "Studio Mac",
    online: true,
    route: "lan",
    cores: 8,
    cpuUsage: 0.2,
    memTotalBytes: 32 * GIB,
    memAvailableBytes: 24 * GIB,
    activeTurns: 0,
    availableAgents: ["claude", "codex"],
    observedAtMs: NOW - 2_000,
    weight: 1.0,
    ...patch,
  };
}

function mockRpcClient(agents: string[]): WorkspaceRpcClient {
  return {
    connection: { state: "connected" },
    hasCapability: (cap: string) => cap === "agents/1",
    listRuntimeAgents: vi.fn(async () => agents.map((id) => ({ id, name: id }))),
  } as unknown as WorkspaceRpcClient;
}

beforeEach(() => {
  mocks.invoke.mockReset();
  mocks.runtimeResources.mockReset();
  mocks.getMachineConnections.mockReset();
  mocks.getMachineCatalog.mockReset();
  mocks.getCloudCatalog.mockReset();
  mocks.connectedCloudClient.mockReset();
  mocks.getSessionStore.mockReset();

  mocks.getSessionStore.mockReturnValue({
    harnesses: [
      { id: "claude", name: "Claude Code", available: true },
      { id: "codex", name: "Codex", available: true },
    ],
    sessions: [],
    projects: [],
  });
  mocks.getMachineConnections.mockReturnValue({
    ready: true,
    machines: [],
    states: {},
    connections: {},
    attachErrors: {},
    error: null,
  });
  mocks.getMachineCatalog.mockReturnValue({ machines: {} });
  mocks.getCloudCatalog.mockReturnValue({
    owner: null,
    revision: null,
    loaded: true,
    orgs: {},
    createMemory: {},
    notices: [],
  });
  mocks.connectedCloudClient.mockReturnValue(null);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("scoreFleetCandidates", () => {
  it("computes deterministic scores using the exact formula and picks the highest host", () => {
    const lanHost = candidate({
      hostId: "mac-studio",
      targetToken: "machine:mac-studio",
      label: "Mac Studio",
      route: "lan",
      cores: 16,
      cpuUsage: 0.25,
      memTotalBytes: 64 * GIB,
      memAvailableBytes: 40 * GIB,
      activeTurns: 1,
      weight: 1.0,
    });
    const relayHost = candidate({
      hostId: "cloud-1",
      targetToken: "cloud:org1:ws1",
      kind: "cloud-vm",
      label: "Cloud VM",
      route: "relay",
      cores: 8,
      cpuUsage: 0.1,
      memTotalBytes: 32 * GIB,
      memAvailableBytes: 20 * GIB,
      activeTurns: 0,
      weight: 1.0,
    });

    const preview = scoreFleetCandidates([relayHost, lanHost], NOW, "codex");

    const expectedLan =
      (1.0 * 16 * (1 - 0.25) * 40 * FLEET_ROUTE_BONUS.lan) / (1 + 1 * 0.25);
    const expectedRelay =
      (1.0 * 8 * (1 - 0.1) * 20 * FLEET_ROUTE_BONUS.relay) / (1 + 0 * 0.25);

    expect(preview.recommendedTarget).toBe("machine:mac-studio");
    expect(preview.recommendedHostId).toBe("mac-studio");
    expect(preview.candidates[0]?.score).toBeCloseTo(expectedLan, 3);
    expect(preview.candidates[1]?.score).toBeCloseTo(expectedRelay, 3);
    expect(preview.candidates.every((c) => c.eligible)).toBe(true);
    expect(preview.explanation).toContain("Mac Studio");
  });

  it("rejects offline, stale (>30s), >=95% CPU, <=5% free RAM, and missing required agent", () => {
    const list: FleetHostCandidateInput[] = [
      candidate({ hostId: "offline", targetToken: "machine:offline", online: false }),
      candidate({ hostId: "stale", targetToken: "machine:stale", observedAtMs: NOW - 31_000 }),
      candidate({ hostId: "hot-cpu", targetToken: "machine:hot-cpu", cpuUsage: 0.95 }),
      candidate({
        hostId: "low-ram",
        targetToken: "machine:low-ram",
        memTotalBytes: 20 * GIB,
        memAvailableBytes: 1 * GIB, // exactly 5%
      }),
      candidate({
        hostId: "no-agent",
        targetToken: "machine:no-agent",
        availableAgents: ["claude"],
      }),
      candidate({
        hostId: "healthy",
        targetToken: "machine:healthy",
        label: "Healthy Box",
        cpuUsage: 0.5,
        memTotalBytes: 16 * GIB,
        memAvailableBytes: 8 * GIB,
        availableAgents: ["codex"],
      }),
    ];

    const preview = scoreFleetCandidates(list, NOW, "codex");
    expect(preview.recommendedHostId).toBe("healthy");
    expect(preview.recommendedTarget).toBe("machine:healthy");

    const byId = new Map(preview.candidates.map((c) => [c.hostId, c]));
    expect(byId.get("offline")).toMatchObject({ eligible: false, rejectionReason: "offline" });
    expect(byId.get("stale")).toMatchObject({ eligible: false, rejectionReason: "stale_telemetry" });
    expect(byId.get("hot-cpu")).toMatchObject({ eligible: false, rejectionReason: "cpu_saturated" });
    expect(byId.get("low-ram")).toMatchObject({ eligible: false, rejectionReason: "low_memory" });
    expect(byId.get("no-agent")).toMatchObject({ eligible: false, rejectionReason: "agent_unavailable" });
    expect(byId.get("healthy")?.eligible).toBe(true);
  });

  it("honors preferredTarget when eligible and falls back with explanation when ineligible", () => {
    const fast = candidate({ hostId: "fast", targetToken: "machine:fast", label: "Fast", cores: 16 });
    const preferred = candidate({ hostId: "pref", targetToken: "machine:pref", label: "Preferred", cores: 4 });
    const offlinePref = candidate({ hostId: "pref", targetToken: "machine:pref", label: "Preferred", online: false });

    const honored = scoreFleetCandidates([fast, preferred], NOW, "codex", "machine:pref");
    expect(honored.recommendedTarget).toBe("machine:pref");
    expect(honored.explanation).toContain("Preferred");

    const fallback = scoreFleetCandidates([fast, offlinePref], NOW, "codex", "machine:pref");
    expect(fallback.recommendedTarget).toBe("machine:fast");
    expect(fallback.explanation).toContain("Preferred is unavailable");
  });
});

describe("fetchFleetPlacementPreview", () => {
  it("uses Tauri fleet_placement_preview command when available", async () => {
    mocks.invoke.mockResolvedValueOnce({
      recommendedTarget: "machine:dev-1",
      recommendedHostId: "dev-1",
      explanation: "Selected Dev Server (LAN)",
      computedAtMs: NOW,
      candidates: [
        {
          hostId: "dev-1",
          targetToken: "machine:dev-1",
          kind: "machine",
          label: "Dev Server",
          online: true,
          route: "lan",
          cores: 16,
          cpuUsage: 0.12,
          memTotalBytes: 64 * GIB,
          memAvailableBytes: 50 * GIB,
          activeTurns: 0,
          availableAgents: ["codex", "claude"],
          observedAtMs: NOW - 1000,
          score: 790.4,
          eligible: true,
          explanation: "LAN · 12% CPU · 50 GB RAM free",
        },
      ],
    });

    const preview = await fetchFleetPlacementPreview({ requiredAgent: "codex" });
    expect(mocks.invoke).toHaveBeenCalledWith("fleet_placement_preview", { requiredAgent: "codex" });
    expect(preview.recommendedTarget).toBe("machine:dev-1");
    expect(preview.candidates).toHaveLength(1);
    expect(preview.candidates[0]?.route).toBe("lan");
  });

  it("falls back to querying connected machine and cloud clients via lifecycle.resources", async () => {
    mocks.invoke.mockRejectedValueOnce(new Error("unknown command fleet_placement_preview"));

    const machineClient = mockRpcClient(["codex", "claude"]);
    const cloudClient = mockRpcClient(["codex"]);

    mocks.getMachineConnections.mockReturnValue({
      ready: true,
      machines: [
        { machineId: "m-1", name: "Mac mini", ssh: null, lastRoute: { kind: "tailscale" } },
        { machineId: "m-off", name: "Sleeping Box", ssh: { host: "box" } },
      ],
      states: {
        "m-1": { state: "direct", route: { kind: "tailscale", endpoint: "100.64.0.1:6768" } },
        "m-off": { state: "offline" },
      },
      connections: {
        "m-1": { client: machineClient },
      },
      attachErrors: {},
      error: null,
    });

    mocks.getCloudCatalog.mockReturnValue({
      owner: "user@example.com",
      revision: "1",
      loaded: true,
      orgs: {
        org1: {
          orgId: "org1",
          workspaces: [
            {
              workspace: {
                id: "ws-1",
                orgId: "org1",
                name: "Cloud GPU",
                provider: "aws",
                state: "ready",
              },
            },
          ],
          sessions: {},
        },
      },
      createMemory: {},
      notices: [],
    });
    mocks.connectedCloudClient.mockReturnValue(cloudClient);

    mocks.runtimeResources.mockImplementation(async (client: WorkspaceRpcClient) => {
      if (client === machineClient) {
        return {
          v: 1,
          cpu: { cores: 12, usage: 0.1 },
          memory: { totalBytes: 64 * GIB, availableBytes: 48 * GIB },
          storage: null,
          observedAt: Date.now(),
        };
      }
      return {
        v: 1,
        cpu: { cores: 4, usage: 0.4 },
        memory: { totalBytes: 16 * GIB, availableBytes: 10 * GIB },
        storage: null,
        observedAt: Date.now(),
      };
    });

    const preview = await fetchFleetPlacementPreview({
      requiredAgent: "codex",
      excludeTargets: ["local"],
    });

    expect(preview.candidates.map((c) => c.targetToken)).not.toContain("local");
    expect(preview.recommendedTarget).toBe("machine:m-1");
    expect(preview.candidates.find((c) => c.hostId === "m-1")?.route).toBe("tailnet");
    expect(preview.candidates.find((c) => c.hostId === "m-off")?.eligible).toBe(false);
    expect(preview.candidates.find((c) => c.targetToken === "cloud:org1:ws-1")?.kind).toBe("cloud-vm");
  });

  it.each([["slow", -10 * 60_000], ["fast", 10 * 60_000]])("does not take a machine whose clock is %s for one that was not heard from", async (_clock, off) => {
    mocks.invoke.mockRejectedValueOnce(new Error("unknown command fleet_placement_preview"));
    const client = mockRpcClient(["codex"]);
    mocks.getMachineConnections.mockReturnValue({
      ready: true,
      machines: [{ machineId: "m-1", name: "Build box", ssh: null, lastRoute: { kind: "lan" } }],
      states: { "m-1": { state: "direct", route: { kind: "lan", endpoint: "192.168.0.2:6768" } } },
      connections: { "m-1": { client } },
      attachErrors: {},
      error: null,
    });
    mocks.getCloudCatalog.mockReturnValue({ owner: null, revision: null, loaded: true, orgs: {}, createMemory: {}, notices: [] });
    mocks.runtimeResources.mockResolvedValue({ v: 1, cpu: { cores: 8, usage: 0.1 }, memory: { totalBytes: 32 * GIB, availableBytes: 20 * GIB }, storage: null, observedAt: Date.now() + off });

    const preview = await fetchFleetPlacementPreview({ requiredAgent: "codex", excludeTargets: ["local"] });
    expect(preview.recommendedTarget).toBe("machine:m-1");
    // Its own clock says nothing about when this computer heard from it.
    expect(Math.abs(preview.candidates[0]!.observedAtMs! - Date.now())).toBeLessThan(5_000);
  });
});

describe("what is not known", () => {
  const nothingMeasured = { online: true, cores: 32, cpuUsage: 0, memTotalBytes: 0, memAvailableBytes: 0, activeTurns: 0 };

  it("is left out, not shown as 0", () => {
    expect(formatResourceSummary(nothingMeasured)).toBe("32 cores");
    expect(formatResourceSummary({ ...nothingMeasured, cores: 0, activeTurns: 1 })).toBe("1 active");
    expect(formatResourceSummary({ ...nothingMeasured, cores: 0 })).toBe("Connected");
    // Measured, and really nothing free or nothing to do.
    expect(formatResourceSummary({ ...nothingMeasured, memTotalBytes: 8 * GIB })).toBe("0% CPU · 0 GB RAM free");
  });

  it("is not made up for this computer either, and a device is described without its score", async () => {
    mocks.invoke.mockRejectedValue(new Error("no such command"));
    const { candidates } = await fetchFleetPlacementPreview({});
    const here = candidates.find((candidate) => candidate.kind === "local")!;
    expect(here.eligible).toBe(true);
    expect(here.explanation).toMatch(/^Local · \d+ cores?$/);
  });
});

describe("formatting helpers", () => {
  it("formats route labels and resource summaries cleanly", () => {
    expect(formatRouteLabel("loopback")).toBe("Local");
    expect(formatRouteLabel("lan")).toBe("LAN");
    expect(formatRouteLabel("tailnet")).toBe("Tailnet");
    expect(formatRouteLabel("ssh-tunnel")).toBe("SSH Tunnel");
    expect(formatRouteLabel("relay")).toBe("Relay");

    expect(
      formatResourceSummary({
        online: true,
        cores: 8,
        cpuUsage: 0.24,
        memAvailableBytes: 18.5 * GIB,
        memTotalBytes: 32 * GIB,
        activeTurns: 2,
      }),
    ).toBe("24% CPU · 18.5 GB RAM free · 2 active");

    expect(
      formatResourceSummary({
        online: false,
        cores: 8,
        cpuUsage: 0.2,
        memAvailableBytes: 16 * GIB,
        memTotalBytes: 32 * GIB,
        activeTurns: 0,
      }),
    ).toBe("Offline");
  });
});
