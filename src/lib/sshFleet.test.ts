import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildMachineRouteCandidates,
  classifyEndpointRouteKind,
  deployRemoteServe,
  discoverSshHosts,
  formatRouteKind,
  pickBestHealthyRoute,
  prepareThreadHandoff,
  rankMachineRoutes,
  selectFleetHost,
  useSshHostDiscovery,
  type DeployRemoteServeRequest,
  type DeployRemoteServeResult,
  type DiscoveredSshHost,
  type FleetPlacementDecision,
  type PrepareThreadHandoffRequest,
  type RankedMachineRoute,
  type ThreadHandoffPayload,
} from "./sshFleet";
import type { PairedMachine } from "@/types/machines";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
}));

vi.mock("@/lib/api", () => ({
  invoke: mocks.invoke,
}));

beforeEach(() => {
  mocks.invoke.mockReset();
});

afterEach(() => {
  cleanup();
});

describe("sshFleet client wrappers", () => {
  it("invokes discover_ssh_hosts with options", async () => {
    const sample: DiscoveredSshHost[] = [
      {
        alias: "gpu-a100",
        hostName: "10.20.30.40",
        user: "ubuntu",
        port: 2222,
        identityFiles: ["/Users/dev/.ssh/id_gpu"],
        proxyJump: "bastion",
        forwardAgent: true,
        sourceFile: "/Users/dev/.ssh/config",
        resolvedViaSshG: true,
      },
    ];
    mocks.invoke.mockResolvedValue(sample);

    const result = await discoverSshHosts({ resolveWithSshG: true });
    expect(result).toEqual(sample);
    expect(mocks.invoke).toHaveBeenCalledExactlyOnceWith("discover_ssh_hosts", {
      options: { resolveWithSshG: true },
    });
  });

  it("invokes deploy_remote_serve with request payload", async () => {
    const request: DeployRemoteServeRequest = {
      target: "gpu-a100",
      version: "0.2.45",
      launcherId: "mac-desktop-1",
      ownershipMode: "auto",
      delivery: { strategy: "airGappedUpload" },
      dryRun: true,
    };
    const response: DeployRemoteServeResult = {
      status: "planned",
      target: "gpu-a100",
      platform: null,
      binaryPath: "$HOME/.terminalx/bin/terminalx-serve-0.2.45",
      ownership: { kind: "managed", launcherId: "mac-desktop-1" },
      remotePort: 6768,
      localTunnelPort: 6768,
      remotePid: null,
      remoteVersion: "0.2.45",
      healthOk: false,
      bootstrapScript: "#!/bin/sh\n...",
      uploadScript: "#!/bin/sh\n...",
      sshTunnelArgs: ["-N", "-L", "127.0.0.1:6768:127.0.0.1:6768", "--", "gpu-a100"],
      message: "Dry-run deployment plan generated",
    };
    mocks.invoke.mockResolvedValue(response);

    const result = await deployRemoteServe(request);
    expect(result).toEqual(response);
    expect(mocks.invoke).toHaveBeenCalledExactlyOnceWith("deploy_remote_serve", { request });
  });

  it("invokes rank_machine_routes and picks the best healthy route", async () => {
    const ranked: RankedMachineRoute[] = [
      {
        routeId: "ts-1",
        kind: "tailscale",
        endpoint: "http://100.80.0.1:6768",
        healthy: true,
        latencyMs: 14,
        score: 2986,
        reason: "tier=3 latency=14ms",
      },
      {
        routeId: "relay-1",
        kind: "relay",
        endpoint: "relay://us-east",
        healthy: true,
        latencyMs: 35,
        score: 965,
        reason: "tier=5 latency=35ms",
      },
    ];
    mocks.invoke.mockResolvedValue(ranked);

    const result = await rankMachineRoutes(
      [
        { routeId: "ts-1", kind: "tailscale", endpoint: "http://100.80.0.1:6768" },
        { routeId: "relay-1", kind: "relay", endpoint: "relay://us-east" },
      ],
      { probeTimeoutMs: 2000, runNetworkProbes: true },
    );

    expect(result).toEqual(ranked);
    expect(mocks.invoke).toHaveBeenCalledExactlyOnceWith("rank_machine_routes", {
      candidates: [
        { routeId: "ts-1", kind: "tailscale", endpoint: "http://100.80.0.1:6768" },
        { routeId: "relay-1", kind: "relay", endpoint: "relay://us-east" },
      ],
      probeTimeoutMs: 2000,
      runNetworkProbes: true,
    });
    expect(pickBestHealthyRoute(result)?.routeId).toBe("ts-1");
    expect(pickBestHealthyRoute([{ ...ranked[0], healthy: false }])).toBeNull();
    expect(formatRouteKind("ssh-tunnel")).toBe("SSH Tunnel");
    expect(formatRouteKind("tailscale")).toBe("Tailscale");
  });

  it("invokes select_fleet_host with telemetry candidates", async () => {
    const decision: FleetPlacementDecision = {
      selectedHostId: "gpu-a100",
      rankedHosts: [
        {
          hostId: "gpu-a100",
          label: "GPU A100",
          eligible: true,
          score: 12.5,
          rejectionReason: null,
        },
      ],
    };
    mocks.invoke.mockResolvedValue(decision);

    const result = await selectFleetHost(
      [
        {
          hostId: "gpu-a100",
          label: "GPU A100",
          connected: true,
          resources: {
            cpuCores: 16,
            cpuUsage: 0.2,
            memoryTotalBytes: 64_000_000_000,
            memoryAvailableBytes: 50_000_000_000,
            observedAtMs: 100_000,
          },
        },
      ],
      101_000,
    );

    expect(result.selectedHostId).toBe("gpu-a100");
    expect(mocks.invoke).toHaveBeenCalledWith("select_fleet_host", expect.objectContaining({ nowMs: 101_000 }));
  });

  it("invokes prepare_thread_handoff with transcript cursor and git transfer state", async () => {
    const request: PrepareThreadHandoffRequest = {
      origin: {
        machineId: "mac-1",
        environmentId: "local",
        workspacePath: "/Users/dev/repo",
        provider: "claude",
      },
      target: {
        machineId: "gpu-a100",
        environmentId: "ssh:gpu-a100",
        workspacePath: "/home/ubuntu/repo",
        provider: "claude",
      },
      cursor: {
        sessionId: "sess-1",
        tabId: "tab-1",
        lastTurnIndex: 7,
        byteOffset: 2048,
      },
      git: {
        branch: "feat/fleet",
        baseCommit: "aaa111",
        headCommit: "bbb222",
        aheadCommits: 1,
        dirtyPatch: "diff --git a/x b/x\n",
      },
      epoch: 2,
    };

    const payload: ThreadHandoffPayload = {
      version: 1,
      handoffId: "hf-1",
      epoch: 2,
      createdAtMs: 10_000,
      expiresAtMs: 910_000,
      origin: request.origin,
      target: request.target,
      cursor: request.cursor,
      git: request.git,
      metadata: {},
      checksumSha256: "deadbeef",
    };
    mocks.invoke.mockResolvedValue(payload);

    const result = await prepareThreadHandoff(request, 10_000);
    expect(result).toEqual(payload);
    expect(mocks.invoke).toHaveBeenCalledExactlyOnceWith("prepare_thread_handoff", {
      request,
      nowMs: 10_000,
    });
  });

  it("useSshHostDiscovery loads hosts and surfaces errors cleanly", async () => {
    mocks.invoke.mockResolvedValueOnce([
      {
        alias: "dev-box",
        hostName: "10.0.0.2",
        user: "root",
        port: 22,
        identityFiles: [],
        proxyJump: null,
        forwardAgent: null,
        sourceFile: "/Users/dev/.ssh/config",
        resolvedViaSshG: false,
      },
    ]);

    const { result } = renderHook(() => useSshHostDiscovery({ resolveWithSshG: false }));
    await waitFor(() => expect(result.current.hosts).toHaveLength(1));
    expect(result.current.hosts[0].alias).toBe("dev-box");
    expect(result.current.error).toBeNull();
  });

  it("buildMachineRouteCandidates constructs ranked failover candidates across LAN, Tailscale, SSH tunnel, and Relay", () => {
    const machine: PairedMachine = {
      machineId: "m-multi",
      name: "GPU Box",
      os: { family: "linux", version: "24.04" },
      version: "0.2.74",
      publicKeyB64: "AAAA",
      directEndpoints: [
        "ws://127.0.0.1:54321/machine/1", // stale loopback tunnel endpoint skipped when ssh transport exists
        "ws://192.168.1.25:6768/machine/1",
        "ws://gpu.tail123.ts.net:6768/machine/1",
      ],
      route: "relayAndNearby",
      pairedAt: 1,
      lastSeenAt: 2,
      ssh: { target: "ubuntu@37.27.224.90", sshPort: 2222, remotePort: 6768 },
      relay: {
        directorUrl: "https://relay.terminalx.ai",
        cellUrl: "https://cell-1.relay.terminalx.ai",
        assignmentEpoch: 1,
        relayHostId: "m-multi",
        relayDeviceId: "dev-1",
        userId: "user-1",
      },
    };

    const withRelay = buildMachineRouteCandidates(machine, { signedInUserId: "user-1" });
    expect(withRelay.map((c) => ({ id: c.routeId, kind: c.kind }))).toEqual([
      { id: "ws://192.168.1.25:6768/machine/1", kind: "lan" },
      { id: "ws://gpu.tail123.ts.net:6768/machine/1", kind: "tailscale" },
      { id: "ssh://ubuntu@37.27.224.90:2222/6768", kind: "ssh-tunnel" },
      { id: "relay", kind: "relay" },
    ]);

    // Signed out or different user excludes relay while preserving direct + SSH routes.
    const withoutRelay = buildMachineRouteCandidates(machine, { signedInUserId: "other-user" });
    expect(withoutRelay.map((c) => c.kind)).toEqual(["lan", "tailscale", "ssh-tunnel"]);
  });

  it("classifyEndpointRouteKind matches Rust federation IPv4 and IPv6 classification rules", () => {
    const fixtures: [string, ReturnType<typeof classifyEndpointRouteKind>][] = [
      ["http://127.0.0.1:6768", "local"],
      ["ws://[::1]:6768/machine/1", "local"],
      ["https://203.0.113.10:6768", "direct"],
      ["ws://[2001:db8::1]:6768/machine/1", "direct"],
      ["http://192.168.1.50:6768", "lan"],
      ["ws://mac-mini.local:6768/machine/1", "lan"],
      ["ws://[fd12:3456::1]:6768/machine/1", "lan"],
      ["ws://[fd7a:115c:beef::1]:6768/machine/1", "lan"],
      ["ws://[fe80::1]:6768/machine/1", "lan"],
      ["ws://[::ffff:192.168.1.5]:6768/machine/1", "lan"],
      ["http://100.101.102.103:6768", "tailscale"],
      ["https://gpu.tail123.ts.net", "tailscale"],
      ["ws://[fd7a:115c:a1e0::1]:6768/machine/1", "tailscale"],
      ["ws://[::ffff:100.64.0.2]:6768/machine/1", "tailscale"],
      ["ssh://gpu-a100", "ssh-tunnel"],
      ["relay://e2ee-us-east", "relay"],
    ];

    for (const [endpoint, expected] of fixtures) {
      expect(classifyEndpointRouteKind(endpoint), endpoint).toBe(expected);
    }

    const ipv6TailscaleMachine: PairedMachine = {
      machineId: "m-v6",
      name: "IPv6 Box",
      os: { family: "linux", version: "24.04" },
      version: "0.2.74",
      publicKeyB64: "AAAA",
      directEndpoints: [
        "ws://[fd7a:115c:a1e0::42]:6768/machine/1",
        "ws://[fd12:3456::9]:6768/machine/1",
      ],
      route: "thisNetwork",
      pairedAt: 1,
      lastSeenAt: null,
    };
    expect(buildMachineRouteCandidates(ipv6TailscaleMachine).map((c) => c.kind)).toEqual([
      "tailscale",
      "lan",
    ]);
  });
});
