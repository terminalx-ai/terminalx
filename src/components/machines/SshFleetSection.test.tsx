import "@testing-library/dom";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SshTunnelStatus } from "@/lib/api";
import type { DeployRemoteServeResult, DiscoveredSshHost } from "@/lib/sshFleet";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  getVersion: vi.fn(async () => "0.2.52"),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@tauri-apps/api/app", () => ({ getVersion: mocks.getVersion }));
vi.mock("@/icons", () => new Proxy({}, {
  has: () => true,
  get: (_, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : prop === "__esModule" ? true : (props: Record<string, unknown>) => <svg {...props} />),
}));

import { INSTALL_COMMAND } from "./HeadlessServerTab";
import { SshFleetSection, buildDeployRequest, sanitizeLauncherId } from "./SshFleetSection";

const GPU_BOX: DiscoveredSshHost = {
  alias: "gpu-box",
  hostName: "10.0.0.42",
  user: "ubuntu",
  port: 2222,
  identityFiles: ["~/.ssh/id_ed25519"],
  proxyJump: "bastion",
  forwardAgent: false,
  sourceFile: "/Users/dev/.ssh/config",
  resolvedViaSshG: true,
};

const BUILD_SERVER: DiscoveredSshHost = {
  alias: "build-srv",
  hostName: "build.internal",
  user: null,
  port: 22,
  identityFiles: [],
  proxyJump: null,
  forwardAgent: null,
  sourceFile: "/Users/dev/.ssh/config",
  resolvedViaSshG: false,
};

function makeResult(overrides: Partial<DeployRemoteServeResult>): DeployRemoteServeResult {
  return {
    status: "ready",
    target: "gpu-box",
    platform: { os: "linux", arch: "x86_64", targetTriple: "linux-x64" },
    binaryPath: "$HOME/.terminalx/bin/terminalx-serve-0.2.52",
    ownership: { kind: "managed", launcherId: "desktop-mac-1" },
    remotePort: 6768,
    localTunnelPort: null,
    remotePid: 4210,
    remoteVersion: "0.2.52",
    healthOk: true,
    bootstrapScript: "",
    uploadScript: "",
    sshTunnelArgs: [],
    message: "Managed terminalx-serve is healthy on port 6768.",
    ...overrides,
  };
}

function makeTunnel(overrides: Partial<SshTunnelStatus> = {}): SshTunnelStatus {
  return {
    tunnelId: "tun-gpu-1",
    target: "gpu-box",
    localPort: 50123,
    remotePort: 6768,
    endpoint: "ws://127.0.0.1:50123/machine/1",
    healthUrl: "http://127.0.0.1:50123/health",
    pid: 7744,
    alive: true,
    health: { ok: true, statusCode: 200, version: "0.2.52", latencyMs: 12 },
    ...overrides,
  };
}

let discovered: DiscoveredSshHost[];
let activeTunnels: SshTunnelStatus[];
let deployHandler: (args: Record<string, unknown>) => Promise<DeployRemoteServeResult> | DeployRemoteServeResult;
let tunnelStartHandler: (args: Record<string, unknown>) => Promise<SshTunnelStatus> | SshTunnelStatus;

beforeEach(() => {
  discovered = [GPU_BOX, BUILD_SERVER];
  activeTunnels = [];
  deployHandler = () => makeResult({});
  tunnelStartHandler = (args) => {
    const req = (args.request ?? {}) as { target?: string; remotePort?: number };
    return makeTunnel({
      target: req.target ?? "gpu-box",
      remotePort: req.remotePort ?? 6768,
    });
  };
  mocks.invoke.mockReset().mockImplementation(async (command: string, args: Record<string, unknown> = {}) => {
    if (command === "discover_ssh_hosts") return discovered;
    if (command === "list_ssh_tunnels") return activeTunnels;
    if (command === "deploy_remote_serve") return deployHandler(args);
    if (command === "start_ssh_tunnel") return tunnelStartHandler(args);
    if (command === "stop_ssh_tunnel") return true;
    if (command === "copy_text") return null;
    throw new Error(`unexpected ${command}`);
  });
});

afterEach(cleanup);

describe("SshFleetSection (PRO-608)", () => {
  it("discovers ~/.ssh/config hosts and displays alias, user, hostname, port, and proxy jump", async () => {
    render(<SshFleetSection machineId="mac-1" />);
    const list = await screen.findByRole("list", { name: "SSH config hosts" });
    const rows = within(list).getAllByTestId("ssh-fleet-host");
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain("gpu-box");
    expect(rows[0].textContent).toContain("ubuntu@10.0.0.42 · port 2222 · via bastion");
    expect(rows[1].textContent).toContain("build-srv");
    expect(rows[1].textContent).toContain("build.internal · port 22");
  });

  it("shows empty state when no SSH hosts are found and supports Refresh", async () => {
    discovered = [];
    render(<SshFleetSection />);
    expect(await screen.findByTestId("ssh-fleet-empty")).toBeTruthy();

    discovered = [GPU_BOX];
    fireEvent.click(screen.getByRole("button", { name: "Refresh SSH config hosts" }));
    const list = await screen.findByRole("list", { name: "SSH config hosts" });
    expect(within(list).getAllByTestId("ssh-fleet-host")).toHaveLength(1);
  });

  it("wires 1-click Deploy terminalx-serve with backend release resolution, live SSH tunnel, actionable needUpload, and error statuses", async () => {
    render(<SshFleetSection machineId="mac_1" />);
    const list = await screen.findByRole("list", { name: "SSH config hosts" });
    const gpuRow = within(list).getAllByTestId("ssh-fleet-host")[0];

    // 1. ready -> starts SSH tunnel automatically and displays live status
    fireEvent.click(within(gpuRow).getByRole("button", { name: "Deploy terminalx-serve to gpu-box" }));
    await waitFor(() => expect(within(gpuRow).getByTestId("ssh-deploy-status").getAttribute("data-deploy-status")).toBe("ready"));
    expect(within(gpuRow).getByTestId("ssh-deploy-status").textContent).toContain("Ready");
    expect(within(gpuRow).getByTestId("ssh-deploy-status").textContent).toContain("linux-x64");
    expect(within(gpuRow).getByTestId("ssh-tunnel-status").textContent).toContain("127.0.0.1:50123 → :6768");
    expect(within(gpuRow).getByTestId("ssh-tunnel-status").textContent).toContain("Healthy (12ms)");
    expect(mocks.invoke).toHaveBeenCalledWith("deploy_remote_serve", {
      request: expect.objectContaining({
        target: "gpu-box",
        sshPort: 2222,
        identityFile: "~/.ssh/id_ed25519",
        version: "0.2.52",
        launcherId: "desktop-mac_1",
        ownershipMode: "auto",
        delivery: {
          strategy: "downloadWithUploadFallback",
          downloadUrlTemplate: "",
        },
      }),
    });
    expect(mocks.invoke).toHaveBeenCalledWith("start_ssh_tunnel", {
      request: {
        target: "gpu-box",
        sshPort: 2222,
        identityFile: "~/.ssh/id_ed25519",
        remotePort: 6768,
        localPort: null,
      },
    });

    // Disconnect tunnel
    fireEvent.click(within(gpuRow).getByRole("button", { name: "Disconnect gpu-box" }));
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("stop_ssh_tunnel", { tunnelId: "tun-gpu-1" }));
    expect(within(gpuRow).queryByTestId("ssh-tunnel-status")).toBeNull();

    // 2. adopted -> also opens tunnel
    deployHandler = () => makeResult({ status: "adopted", ownership: { kind: "external" }, message: "Adopted existing systemd daemon." });
    fireEvent.click(within(gpuRow).getByRole("button", { name: "Deploy terminalx-serve to gpu-box" }));
    await waitFor(() => expect(within(gpuRow).getByTestId("ssh-deploy-status").getAttribute("data-deploy-status")).toBe("adopted"));
    expect(within(gpuRow).getByTestId("ssh-deploy-status").textContent).toContain("Adopted");
    expect(within(gpuRow).getByTestId("ssh-tunnel-status")).toBeTruthy();

    // 3. needUpload (air-gapped fallback) -> shows copyable install command and Retry button
    deployHandler = () => makeResult({ status: "needUpload", healthOk: false, remotePid: null, message: "download_failed" });
    fireEvent.click(within(gpuRow).getByRole("button", { name: "Deploy terminalx-serve to gpu-box" }));
    await waitFor(() => expect(within(gpuRow).getByTestId("ssh-deploy-status").getAttribute("data-deploy-status")).toBe("needUpload"));
    const statusBox = within(gpuRow).getByTestId("ssh-deploy-status");
    expect(statusBox.textContent).toContain("Upload needed");
    expect(statusBox.textContent).toContain(INSTALL_COMMAND);
    fireEvent.click(within(statusBox).getByRole("button", { name: "Copy install command" }));
    expect(await within(statusBox).findByRole("button", { name: "Install command copied" })).toBeTruthy();
    expect(mocks.invoke).toHaveBeenCalledWith("copy_text", { text: INSTALL_COMMAND });

    // Retry from needUpload succeeds cleanly
    deployHandler = () => makeResult({ status: "ready" });
    fireEvent.click(within(statusBox).getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(within(gpuRow).getByTestId("ssh-deploy-status").getAttribute("data-deploy-status")).toBe("ready"));

    // 4. error (rejected command)
    deployHandler = () => { throw new Error("Permission denied (publickey)."); };
    fireEvent.click(within(gpuRow).getByRole("button", { name: "Deploy terminalx-serve to gpu-box" }));
    await waitFor(() => expect(within(gpuRow).getByTestId("ssh-deploy-status").getAttribute("data-deploy-status")).toBe("error"));
    expect(within(gpuRow).getByTestId("ssh-deploy-status").textContent).toContain("Permission denied (publickey).");
  });

  it("surfaces active ad-hoc SSH connections from OpenSshHostDialog and supports disconnecting them", async () => {
    activeTunnels = [
      makeTunnel({
        tunnelId: "tun-adhoc-1",
        target: "root@37.27.224.90",
        localPort: 54321,
        remotePort: 6768,
        endpoint: "ws://127.0.0.1:54321/machine/1",
      }),
    ];
    render(<SshFleetSection machineId="mac-1" />);

    const activeSection = await screen.findByTestId("ssh-active-tunnels");
    const row = within(activeSection).getByTestId("ssh-active-tunnel");
    expect(row.textContent).toContain("root@37.27.224.90");
    expect(row.textContent).toContain("127.0.0.1:54321 → :6768");
    expect(row.textContent).toContain("Healthy (12ms)");

    fireEvent.click(within(row).getByRole("button", { name: "Disconnect root@37.27.224.90" }));
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("stop_ssh_tunnel", { tunnelId: "tun-adhoc-1" }));
    expect(screen.queryByTestId("ssh-active-tunnels")).toBeNull();
  });

  it("builds deploy requests with empty downloadUrlTemplate by default and sanitizes launcher IDs", () => {
    const req = buildDeployRequest(GPU_BOX, { version: "latest", launcherId: "desktop-mac-1" });
    expect(req.delivery).toEqual({
      strategy: "downloadWithUploadFallback",
      downloadUrlTemplate: "",
    });
    expect(sanitizeLauncherId(null)).toBe("desktop-local");
    expect(sanitizeLauncherId("mac 1/2:3")).toBe("desktop-mac-1-2-3");
  });
});
