import "@testing-library/dom";
import { cleanup, fireEvent, render as baseRender, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MachineFolder, MachineProject, WorkspaceRpcClient } from "@terminalx/portable/workspace";
import type { SshTunnelStatus } from "@/lib/api";
import type {
  DeployRemoteServeResult,
  DiscoveredSshHost,
  SshConnectAndPairResult,
  SshHostKeyInspection,
} from "@/lib/sshFleet";
import type { PairedMachine } from "@/types/machines";
import { pairedMachine } from "./machineFixtures.test-utils";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  getVersion: vi.fn(async () => "0.2.52"),
  refreshPairedMachines: vi.fn(async () => undefined),
  startMachineSession: vi.fn(),
  workspaceConnection: vi.fn(async () => null as { client: WorkspaceRpcClient } | null),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@tauri-apps/api/app", () => ({ getVersion: mocks.getVersion }));
vi.mock("@/lib/machineConnections", () => ({
  getMachineConnections: () => ({ connections: {} }),
  refreshPairedMachines: mocks.refreshPairedMachines,
}));
vi.mock("@/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api")>()),
  workspaceConnection: mocks.workspaceConnection,
}));
vi.mock("./machineNewSession", () => ({
  startMachineSession: mocks.startMachineSession,
}));
vi.mock("@/icons", () => new Proxy({}, {
  has: () => true,
  get: (_, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : prop === "__esModule" ? true : (props: Record<string, unknown>) => <svg {...props} />),
}));

import { INSTALL_COMMAND } from "./HeadlessServerTab";
import {
  SshFleetSection,
  buildDeployRequest,
  buildFleetConnectAndPairRequest,
  sanitizeLauncherId,
} from "./SshFleetSection";
import { TooltipProvider } from "@/components/ui/tooltip";

const render = (ui: Parameters<typeof baseRender>[0], options?: Parameters<typeof baseRender>[1]) => baseRender(ui, { wrapper: TooltipProvider, ...options });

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

const PAIRED_GPU: PairedMachine = pairedMachine({
  machineId: "ssh-gpu-1",
  name: "gpu-box",
  os: { family: "linux", version: "24.04" },
  version: "0.2.52",
  hasWindow: false,
  ssh: {
    target: "gpu-box",
    sshPort: 2222,
    identityFile: "~/.ssh/id_ed25519",
    remotePort: 6768,
    configPath: null,
  },
});

function makeResult(overrides: Partial<DeployRemoteServeResult> = {}): DeployRemoteServeResult {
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

function makeInspection(overrides: Partial<SshHostKeyInspection> = {}): SshHostKeyInspection {
  return {
    host: "10.0.0.42",
    port: 2222,
    known: true,
    changed: false,
    fingerprints: [
      {
        keyType: "ssh-ed25519",
        sha256: "SHA256:GPUHOSTFINGERPRINT0001",
        rawKey: "AAAAC3NzaC1lZDI1NTE5AAAAIGpuKey",
      },
    ],
    knownHostsLine: "[10.0.0.42]:2222 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGpuKey",
    remediationCommand: null,
    ...overrides,
  };
}

function makeFakeRpcClient(): WorkspaceRpcClient {
  const folder: MachineFolder = {
    name: "trainer",
    path: "/home/ubuntu/trainer",
    git: { branch: "main", github: true },
    projectId: null,
  };
  const added: MachineProject = {
    projectId: "proj-trainer-1",
    name: "trainer",
    path: "/home/ubuntu/trainer",
    kind: "git",
    defaultBranch: "main",
    archived: false,
  };
  return {
    browseMachineFolders: vi.fn(async () => ({
      path: "/home/ubuntu",
      parent: "/home",
      home: "/home/ubuntu",
      truncated: false,
      entries: [folder],
    })),
    addMachineProject: vi.fn(async () => added),
  } as unknown as WorkspaceRpcClient;
}

let discovered: DiscoveredSshHost[];
let activeTunnels: SshTunnelStatus[];
let hostKeyHandler: (args: Record<string, unknown>) => Promise<SshHostKeyInspection> | SshHostKeyInspection;
let connectAndPairHandler: (args: Record<string, unknown>) => Promise<SshConnectAndPairResult> | SshConnectAndPairResult;

beforeEach(() => {
  discovered = [GPU_BOX, BUILD_SERVER];
  activeTunnels = [];
  hostKeyHandler = () => makeInspection();
  connectAndPairHandler = () => ({
    deploy: makeResult(),
    tunnel: makeTunnel(),
    machine: PAIRED_GPU,
    fallbackToManualPair: false,
    fallbackReason: null,
  });
  mocks.refreshPairedMachines.mockReset().mockResolvedValue(undefined);
  mocks.startMachineSession.mockReset();
  mocks.workspaceConnection.mockReset().mockResolvedValue(null);
  mocks.invoke.mockReset().mockImplementation(async (command: string, args: Record<string, unknown> = {}) => {
    if (command === "discover_ssh_hosts") return discovered;
    if (command === "list_ssh_tunnels") return activeTunnels;
    if (command === "inspect_ssh_host_key") return hostKeyHandler(args);
    if (command === "ssh_connect_and_pair") return connectAndPairHandler(args);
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

  it("confirms first-time unknown host keys inline and blocks changed host keys with ssh-keygen -R", async () => {
    hostKeyHandler = () => makeInspection({ known: false, changed: false });
    render(<SshFleetSection machineId="mac_1" />);
    const list = await screen.findByRole("list", { name: "SSH config hosts" });
    const gpuRow = within(list).getAllByTestId("ssh-fleet-host")[0];

    fireEvent.click(within(gpuRow).getByRole("button", { name: "Deploy terminalx-serve to gpu-box" }));
    const confirmCard = await within(gpuRow).findByTestId("ssh-host-key-confirm");
    expect(confirmCard.textContent).toContain("SHA256:GPUHOSTFINGERPRINT0001");
    expect(mocks.invoke).not.toHaveBeenCalledWith("ssh_connect_and_pair", expect.anything());

    fireEvent.click(within(confirmCard).getByRole("button", { name: "Trust and connect" }));
    await waitFor(() =>
      expect(mocks.invoke).toHaveBeenCalledWith("ssh_connect_and_pair", {
        request: expect.objectContaining({
          target: "gpu-box",
          localPort: null,
          trustHostKey: expect.objectContaining({ expectedSha256: "SHA256:GPUHOSTFINGERPRINT0001" }),
        }),
      }),
    );

    // Changed key blocks blindly connecting
    hostKeyHandler = () =>
      makeInspection({
        known: true,
        changed: true,
        remediationCommand: "ssh-keygen -R [10.0.0.42]:2222",
      });
    fireEvent.click(within(gpuRow).getByRole("button", { name: "Deploy terminalx-serve to gpu-box" }));
    const changedCard = await within(gpuRow).findByTestId("ssh-host-key-changed");
    expect(changedCard.textContent).toContain("ssh-keygen -R [10.0.0.42]:2222");
    expect(within(changedCard).queryByRole("button", { name: "Trust and connect" })).toBeNull();
  });

  it("runs 1-click sshConnectAndPair with localPort: null, refreshes paired machines, opens AddMachineProjectDialog, and starts session", async () => {
    const rpcClient = makeFakeRpcClient();
    mocks.workspaceConnection.mockResolvedValue({ client: rpcClient });

    render(<SshFleetSection machineId="mac_1" />);
    const list = await screen.findByRole("list", { name: "SSH config hosts" });
    const gpuRow = within(list).getAllByTestId("ssh-fleet-host")[0];

    fireEvent.click(within(gpuRow).getByRole("button", { name: "Deploy terminalx-serve to gpu-box" }));
    await waitFor(() => expect(mocks.refreshPairedMachines).toHaveBeenCalled());
    expect(mocks.invoke).toHaveBeenCalledWith("ssh_connect_and_pair", {
      request: expect.objectContaining({
        target: "gpu-box",
        sshPort: 2222,
        identityFile: "~/.ssh/id_ed25519",
        localPort: null,
        launcherId: "desktop-mac_1",
      }),
    });

    const projectDialog = await screen.findByTestId("add-machine-project");
    fireEvent.click(await within(projectDialog).findByText("trainer"));
    fireEvent.click(within(projectDialog).getByRole("button", { name: "Add project" }));
    await waitFor(() =>
      expect(mocks.startMachineSession).toHaveBeenCalledWith("ssh-gpu-1", "proj-trainer-1"),
    );

    // Disconnect tunnel works cleanly
    fireEvent.click(within(gpuRow).getByRole("button", { name: "Disconnect gpu-box" }));
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("stop_ssh_tunnel", { tunnelId: "tun-gpu-1" }));
    expect(within(gpuRow).queryByTestId("ssh-tunnel-status")).toBeNull();
  });

  it("handles needUpload, fallbackToManualPair, and error states cleanly", async () => {
    render(<SshFleetSection machineId="mac_1" />);
    const list = await screen.findByRole("list", { name: "SSH config hosts" });
    const gpuRow = within(list).getAllByTestId("ssh-fleet-host")[0];

    // 1. needUpload
    connectAndPairHandler = () => ({
      deploy: makeResult({ status: "needUpload", healthOk: false, remotePid: null, message: "download_failed" }),
      tunnel: null,
      machine: null,
      fallbackToManualPair: false,
      fallbackReason: null,
    });
    fireEvent.click(within(gpuRow).getByRole("button", { name: "Deploy terminalx-serve to gpu-box" }));
    await waitFor(() => expect(within(gpuRow).getByTestId("ssh-deploy-status").getAttribute("data-deploy-status")).toBe("needUpload"));
    const statusBox = within(gpuRow).getByTestId("ssh-deploy-status");
    expect(statusBox.textContent).toContain(INSTALL_COMMAND);
    fireEvent.click(within(statusBox).getByRole("button", { name: "Copy install command" }));
    expect(await within(statusBox).findByRole("button", { name: "Install command copied" })).toBeTruthy();

    // 2. fallbackToManualPair (legacy server)
    connectAndPairHandler = () => ({
      deploy: makeResult({ status: "adopted", remoteVersion: "0.2.46" }),
      tunnel: makeTunnel(),
      machine: null,
      fallbackToManualPair: true,
      fallbackReason: "Legacy server requires manual pairing code.",
    });
    fireEvent.click(within(gpuRow).getByRole("button", { name: "Deploy terminalx-serve to gpu-box" }));
    const fallback = await within(gpuRow).findByTestId("ssh-fleet-manual-pair-fallback");
    expect(fallback.textContent).toContain("Legacy server requires manual pairing code.");
    expect(within(fallback).getByTestId("ssh-fleet-manual-pair-button")).toBeTruthy();

    // 3. error
    connectAndPairHandler = () => {
      throw new Error("Permission denied (publickey).");
    };
    fireEvent.click(within(gpuRow).getByRole("button", { name: "Deploy terminalx-serve to gpu-box" }));
    await waitFor(() => expect(within(gpuRow).getByTestId("ssh-deploy-status").getAttribute("data-deploy-status")).toBe("error"));
    expect(within(gpuRow).getByTestId("ssh-deploy-status").textContent).toContain("Permission denied (publickey).");
  });

  it("asks about an old copy before it opens the folders, and opens them after a Not now", async () => {
    localStorage.clear();
    connectAndPairHandler = () => ({
      deploy: makeResult({ status: "adopted", binaryPath: "/home/ubuntu/.terminalx/bin/terminalx-serve-0.2.82" }),
      tunnel: makeTunnel(),
      machine: { ...PAIRED_GPU, ssh: { target: "gpu-box", remotePort: 6768 } },
      fallbackToManualPair: false,
      fallbackReason: null,
    });
    const known = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (command: string, args: Record<string, unknown> = {}) =>
      command === "server_look" ? { look: { copies: [] }, way: { way: "restartNeeded", pid: 7, from: "0.2.82" }, newest: "0.2.83", noVersion: null } : known(command, args),
    );
    mocks.workspaceConnection.mockResolvedValue({ client: makeFakeRpcClient() });
    render(<SshFleetSection machineId="mac_1" />);
    fireEvent.click(await screen.findByRole("button", { name: "Deploy terminalx-serve to gpu-box" }));
    const question = await screen.findByRole("group", { name: /^Bring .* up to date\?$/ });
    expect(screen.queryByRole("dialog", { name: /folder|project/i })).toBeNull();
    fireEvent.click(within(question).getByRole("button", { name: "Not now" }));
    expect(await screen.findByRole("dialog", { name: /folder|project/i })).toBeTruthy();
    expect(mocks.invoke.mock.calls.some(([command]) => command === "server_bring_up")).toBe(false);
  });

  it.each([
    [
      "says that it cannot be set up or started again while no release for servers is signed",
      "no_signed_release:there is no signed TerminalX for servers from 0.2.52 to 0.2.83",
      "· TerminalX can't be set up or started again on this server yet. The version for servers that this app installs isn't out yet. Nothing was installed on your server, and servers where TerminalX is running go on as before. Try again later; you won't need a new version of the app for it.",
    ],
    [
      "does not say so when the look-up failed",
      "no_signed_release:list releases from https://api.github.com/repos: Connection refused",
      "· no_signed_release:list releases from https://api.github.com/repos: Connection refused",
    ],
    [
      "shows a message it does not know whole",
      "serve_exited:could not open the store: the disk is full and nothing could be written to it",
      "· serve_exited:could not open the store: the disk is full and nothing could be written to it",
    ],
  ])("%s", async (_, message, shown) => {
    connectAndPairHandler = () => ({
      deploy: makeResult({ status: "error", healthOk: false, remotePid: null, message }),
      tunnel: null,
      machine: null,
      fallbackToManualPair: false,
      fallbackReason: null,
    });
    render(<SshFleetSection machineId="mac_1" />);
    const list = await screen.findByRole("list", { name: "SSH config hosts" });
    const gpuRow = within(list).getAllByTestId("ssh-fleet-host")[0];
    fireEvent.click(within(gpuRow).getByRole("button", { name: "Deploy terminalx-serve to gpu-box" }));
    const text = await within(gpuRow).findByText(shown);
    expect(within(gpuRow).getByTestId("ssh-deploy-status").getAttribute("data-deploy-status")).toBe("error");
    expect(text.className).not.toContain("truncate");
  });

  it("surfaces active ad-hoc SSH connections and supports disconnecting them", async () => {
    activeTunnels = [
      makeTunnel({
        tunnelId: "tun-adhoc-1",
        target: "root@203.0.113.10",
        localPort: 54321,
        remotePort: 6768,
        endpoint: "ws://127.0.0.1:54321/machine/1",
      }),
    ];
    render(<SshFleetSection machineId="mac-1" />);

    const activeSection = await screen.findByTestId("ssh-active-tunnels");
    const row = within(activeSection).getByTestId("ssh-active-tunnel");
    expect(row.textContent).toContain("root@203.0.113.10");
    expect(row.textContent).toContain("127.0.0.1:54321 → :6768");

    fireEvent.click(within(row).getByRole("button", { name: "Disconnect root@203.0.113.10" }));
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("stop_ssh_tunnel", { tunnelId: "tun-adhoc-1" }));
    expect(screen.queryByTestId("ssh-active-tunnels")).toBeNull();
  });

  it("builds requests with localPort: null, empty downloadUrlTemplate, and sanitized launcher IDs", () => {
    const req = buildFleetConnectAndPairRequest(GPU_BOX, { version: "latest", launcherId: "desktop-mac-1" });
    expect(req.localPort).toBeNull();
    expect(req.delivery).toEqual({
      strategy: "downloadWithUploadFallback",
      downloadUrlTemplate: "",
    });
    const legacy = buildDeployRequest(GPU_BOX, { version: "latest", launcherId: "desktop-mac-1" });
    expect(legacy.target).toBe("gpu-box");
    expect(sanitizeLauncherId(null)).toBe("desktop-local");
    expect(sanitizeLauncherId("mac 1/2:3")).toBe("desktop-mac-1-2-3");
  });
});
