// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostConnection } from "../transport/connection";
import { HostApi, type TransferJobStatus } from "./host-api";
import {
  formatTransferBytes,
  isTransferActive,
  isTransferTerminal,
  partitionFleetMachines,
  TRANSFER_FLEET_FORBIDDEN_MESSAGE,
  useSshFleet,
  useWorkspaceTransfer,
  type SshFleetController,
  type WorkspaceTransferController,
} from "./use-transfer-fleet";

vi.mock("expo-crypto", () => ({ randomUUID: () => "transfer-client" }));
vi.mock("expo-secure-store", () => ({
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 5,
  getItemAsync: async () => null,
  setItemAsync: async () => undefined,
  deleteItemAsync: async () => undefined,
}));

function makeApi(
  handler: (method: string, params?: Record<string, unknown>) => Promise<{ ok: true; value: unknown } | { ok: false; refusal: { code?: string; message: string } }>,
) {
  const request = vi.fn(handler);
  const api = new HostApi({
    request,
    onEvent: () => () => {},
    reassemblesFragments: async () => true,
  } as unknown as HostConnection);
  return { api, request };
}

function makeJob(state: TransferJobStatus["state"], percent = 50): TransferJobStatus {
  return {
    transferId: "tr-1",
    sessionId: "s1",
    targetId: "m-2",
    targetName: "GPU Box",
    projectName: "terminalx",
    branch: "feat/p2",
    kind: "gitBundle",
    state,
    bytesTransferred: 512_000,
    totalBytes: 1_024_000,
    percent,
    includeConversation: true,
    message: null,
    error: null,
    createdAt: "2026-12-11T17:00:00Z",
    updatedAt: "2026-12-11T17:00:05Z",
  };
}

describe("PRO-637 pure helpers", () => {
  it("classifies transfer states and formats bytes", () => {
    expect(isTransferActive("packing")).toBe(true);
    expect(isTransferActive("transferring")).toBe(true);
    expect(isTransferTerminal("completed")).toBe(true);
    expect(isTransferTerminal("cancelled")).toBe(true);
    expect(isTransferTerminal("failed")).toBe(true);
    expect(formatTransferBytes(0)).toBe("0 B");
    expect(formatTransferBytes(512)).toBe("512 B");
    expect(formatTransferBytes(2048)).toBe("2.0 KB");
    expect(formatTransferBytes(1_572_864)).toBe("1.5 MB");
  });

  it("partitions SSH fleet into online, offline, active tunnels, and discovered hosts", () => {
    const partitioned = partitionFleetMachines({
      pairedMachines: [
        {
          machineId: "m1",
          name: "GPU Box",
          os: "linux",
          version: "1.0.0",
          route: "auto",
          lastRoute: "direct",
          lastSeenAt: 1000,
          hasSsh: true,
          sshTarget: "gpu.local",
          sshPort: 22,
          tunnelActive: true,
          tunnelHealthy: true,
        },
        {
          machineId: "m2",
          name: "Old Mini",
          os: "macos",
          version: "1.0.0",
          route: "relay",
          lastRoute: null,
          lastSeenAt: null,
          hasSsh: false,
          sshTarget: null,
          sshPort: null,
          tunnelActive: false,
          tunnelHealthy: false,
        },
      ],
      tunnels: [
        { tunnelId: "t1", target: "gpu.local", remotePort: 9999, alive: true, healthy: true, latencyMs: 12 },
        { tunnelId: "t2", target: "dead.local", remotePort: 9999, alive: false, healthy: false, latencyMs: 0 },
      ],
      discoveredHosts: [
        { alias: "staging", hostName: "10.0.0.5", user: "dev", port: 22, hasIdentityFile: true, proxyJump: null },
      ],
    });

    expect(partitioned.online.map((m) => m.machineId)).toEqual(["m1"]);
    expect(partitioned.offline.map((m) => m.machineId)).toEqual(["m2"]);
    expect(partitioned.activeTunnels.map((t) => t.tunnelId)).toEqual(["t1"]);
    expect(partitioned.discovered.map((d) => d.alias)).toEqual(["staging"]);
  });
});

describe("useSshFleet & useWorkspaceTransfer hooks", () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    vi.useRealTimers();
    await act(async () => root.unmount());
    container.remove();
  });

  it("loads SSH Fleet listing when multiMachineTransfer capability is advertised", async () => {
    const { api } = makeApi(async (method) => {
      if (method === "sync.capabilities") return { ok: true, value: { multiMachineTransfer: 1 } };
      if (method === "sshFleet.list") {
        return {
          ok: true,
          value: {
            pairedMachines: [
              {
                machineId: "m1",
                name: "Linux Rig",
                os: "linux",
                version: "1.0.0",
                route: "direct",
                lastRoute: "direct",
                lastSeenAt: 1000,
                hasSsh: true,
                sshTarget: "rig.local",
                sshPort: 22,
                tunnelActive: true,
                tunnelHealthy: true,
              },
            ],
            tunnels: [],
            discoveredHosts: [],
          },
        };
      }
      return { ok: true, value: {} };
    });

    let ctrl!: SshFleetController;
    function Harness() {
      ctrl = useSshFleet(api);
      return null;
    }

    await act(async () => { root.render(<Harness />); });
    expect(ctrl.supported).toBe(true);
    expect(ctrl.onlineMachines.map((m) => m.name)).toEqual(["Linux Rig"]);
  });

  it("starts host-to-host transfer, polls progress until completed, and enforces Viewer gating", async () => {
    vi.useFakeTimers();
    let pollCount = 0;

    const { api, request } = makeApi(async (method) => {
      if (method === "sync.capabilities") return { ok: true, value: { multiMachineTransfer: 1 } };
      if (method === "transfer.targets") {
        return {
          ok: true,
          value: {
            sessionId: "s1",
            sourceProjectName: "terminalx",
            sourceBranch: "feat/p2",
            targets: [
              { id: "m-2", kind: "machine", name: "GPU Box", os: "linux", available: true, route: "direct", sshTarget: null, lastSeenAt: 1000 },
              { id: "m-3", kind: "ssh_machine", name: "Offline Box", os: "linux", available: false, route: "relay", sshTarget: "off.local", lastSeenAt: null },
            ],
          },
        };
      }
      if (method === "transfer.status") {
        pollCount += 1;
        if (pollCount === 1) return { ok: true, value: { transfer: null, transfers: [] } };
        return { ok: true, value: { transfer: makeJob("completed", 100), transfers: [makeJob("completed", 100)] } };
      }
      if (method === "transfer.start") {
        return { ok: true, value: { transfer: makeJob("transferring", 40) } };
      }
      if (method === "transfer.cancel") {
        return { ok: true, value: { transferId: "tr-1", cancelled: true, transfer: makeJob("cancelled", 40) } };
      }
      return { ok: true, value: {} };
    });

    // Viewer blocked from starting transfer
    let viewerCtrl!: WorkspaceTransferController;
    function ViewerHarness() {
      viewerCtrl = useWorkspaceTransfer(api, "s1", { deviceScope: "viewer", pollIntervalMs: 500 });
      return null;
    }
    await act(async () => { root.render(<ViewerHarness />); });
    expect(viewerCtrl.availableTargets.map((t) => t.id)).toEqual(["m-2"]);

    let denied!: Awaited<ReturnType<WorkspaceTransferController["startTransfer"]>>;
    await act(async () => { denied = await viewerCtrl.startTransfer({ targetId: "m-2" }); });
    expect(denied).toEqual({ ok: false, message: TRANSFER_FLEET_FORBIDDEN_MESSAGE, code: "forbidden" });
    expect(request).not.toHaveBeenCalledWith("transfer.start", expect.anything());

    // Driver starts transfer and auto-poll advances to completed
    pollCount = 0;
    let driverCtrl!: WorkspaceTransferController;
    function DriverHarness() {
      driverCtrl = useWorkspaceTransfer(api, "s1", { deviceScope: "driver", pollIntervalMs: 500 });
      return null;
    }
    await act(async () => { root.render(<DriverHarness />); });

    await act(async () => {
      await driverCtrl.startTransfer({ targetId: "m-2", includeUncommitted: true, includeConversation: true });
    });
    expect(driverCtrl.activeTransfer?.state).toBe("transferring");

    await act(async () => { await vi.advanceTimersByTimeAsync(550); });
    expect(driverCtrl.activeTransfer?.state).toBe("completed");
    expect(driverCtrl.activeTransfer?.percent).toBe(100);
  });
});
