import "@testing-library/dom";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DeployRemoteServeResult, DiscoveredSshHost } from "@/lib/sshFleet";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  getVersion: vi.fn(async () => "0.2.45"),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@tauri-apps/api/app", () => ({ getVersion: mocks.getVersion }));
vi.mock("@/icons", () => new Proxy({}, {
  has: () => true,
  get: (_, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : prop === "__esModule" ? true : (props: Record<string, unknown>) => <svg {...props} />),
}));

import { SshFleetSection, sanitizeLauncherId } from "./SshFleetSection";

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
    platform: { os: "linux", arch: "x86_64", targetTriple: "x86_64-unknown-linux-musl" },
    binaryPath: "$HOME/.terminalx/bin/terminalx-serve-0.2.45",
    ownership: { kind: "managed", launcherId: "desktop-mac-1" },
    remotePort: 6768,
    localTunnelPort: null,
    remotePid: 4210,
    remoteVersion: "0.2.45",
    healthOk: true,
    bootstrapScript: "",
    uploadScript: "",
    sshTunnelArgs: [],
    message: "Managed terminalx-serve is healthy on port 6768.",
    ...overrides,
  };
}

let discovered: DiscoveredSshHost[];
let deployHandler: (args: Record<string, unknown>) => Promise<DeployRemoteServeResult> | DeployRemoteServeResult;

beforeEach(() => {
  discovered = [GPU_BOX, BUILD_SERVER];
  deployHandler = () => makeResult({});
  mocks.invoke.mockReset().mockImplementation(async (command: string, args: Record<string, unknown> = {}) => {
    if (command === "discover_ssh_hosts") return discovered;
    if (command === "deploy_remote_serve") return deployHandler(args);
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

  it("wires 1-click Deploy terminalx-serve and renders ready, adopted, needUpload, and error statuses", async () => {
    render(<SshFleetSection machineId="mac_1" />);
    const list = await screen.findByRole("list", { name: "SSH config hosts" });
    const gpuRow = within(list).getAllByTestId("ssh-fleet-host")[0];

    // 1. ready
    fireEvent.click(within(gpuRow).getByRole("button", { name: "Deploy terminalx-serve to gpu-box" }));
    await waitFor(() => expect(within(gpuRow).getByTestId("ssh-deploy-status").getAttribute("data-deploy-status")).toBe("ready"));
    expect(within(gpuRow).getByTestId("ssh-deploy-status").textContent).toContain("Ready");
    expect(within(gpuRow).getByTestId("ssh-deploy-status").textContent).toContain("x86_64-unknown-linux-musl");
    expect(mocks.invoke).toHaveBeenCalledWith("deploy_remote_serve", {
      request: expect.objectContaining({
        target: "gpu-box",
        sshPort: 2222,
        identityFile: "~/.ssh/id_ed25519",
        version: "0.2.45",
        launcherId: "desktop-mac_1",
        ownershipMode: "auto",
      }),
    });

    // 2. adopted
    deployHandler = () => makeResult({ status: "adopted", ownership: { kind: "external" }, message: "Adopted existing systemd daemon." });
    fireEvent.click(within(gpuRow).getByRole("button", { name: "Deploy terminalx-serve to gpu-box" }));
    await waitFor(() => expect(within(gpuRow).getByTestId("ssh-deploy-status").getAttribute("data-deploy-status")).toBe("adopted"));
    expect(within(gpuRow).getByTestId("ssh-deploy-status").textContent).toContain("Adopted");

    // 3. needUpload (air-gapped fallback)
    deployHandler = () => makeResult({ status: "needUpload", healthOk: false, remotePid: null, message: "Remote download blocked; upload binary over SSH." });
    fireEvent.click(within(gpuRow).getByRole("button", { name: "Deploy terminalx-serve to gpu-box" }));
    await waitFor(() => expect(within(gpuRow).getByTestId("ssh-deploy-status").getAttribute("data-deploy-status")).toBe("needUpload"));
    expect(within(gpuRow).getByTestId("ssh-deploy-status").textContent).toContain("Upload needed");

    // 4. error (rejected command)
    deployHandler = () => { throw new Error("Permission denied (publickey)."); };
    fireEvent.click(within(gpuRow).getByRole("button", { name: "Deploy terminalx-serve to gpu-box" }));
    await waitFor(() => expect(within(gpuRow).getByTestId("ssh-deploy-status").getAttribute("data-deploy-status")).toBe("error"));
    expect(within(gpuRow).getByTestId("ssh-deploy-status").textContent).toContain("Permission denied (publickey).");
  });

  it("sanitizes launcher IDs to valid safe tokens", () => {
    expect(sanitizeLauncherId(null)).toBe("desktop-local");
    expect(sanitizeLauncherId("mac 1/2:3")).toBe("desktop-mac-1-2-3");
  });
});
