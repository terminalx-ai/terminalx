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
  openFileDialog: vi.fn(),
  refreshPairedMachines: vi.fn(async () => undefined),
  startMachineSession: vi.fn(),
  connections: {} as Record<string, { client: WorkspaceRpcClient }>,
  workspaceConnection: vi.fn(async () => null as { client: WorkspaceRpcClient } | null),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@tauri-apps/api/app", () => ({ getVersion: mocks.getVersion }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: mocks.openFileDialog }));
vi.mock("@/lib/machineConnections", () => ({
  getMachineConnections: () => ({ connections: mocks.connections }),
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
  OpenSshHostDialog,
  buildConnectAndPairRequest,
  buildConnectRequest,
  buildTunnelRequest,
  parseSshHostTarget,
  shortSshConfigPath,
} from "./OpenSshHostDialog";
import { TooltipProvider } from "@/components/ui/tooltip";

const render = (ui: Parameters<typeof baseRender>[0], options?: Parameters<typeof baseRender>[1]) => baseRender(ui, { wrapper: TooltipProvider, ...options });

const DEV_BOX: DiscoveredSshHost = {
  alias: "dev-box.internal",
  hostName: "10.0.1.20",
  user: "ubuntu",
  port: 2222,
  identityFiles: ["/Users/dev/.ssh/id_ed25519"],
  proxyJump: null,
  forwardAgent: true,
  sourceFile: "/Users/dev/.ssh/config",
  resolvedViaSshG: true,
};

const GPU_NODE: DiscoveredSshHost = {
  alias: "gpu-cluster-east",
  hostName: "gpu.example.net",
  user: "ops",
  port: 22,
  identityFiles: [],
  proxyJump: "bastion",
  forwardAgent: false,
  sourceFile: "/Users/dev/.ssh/config",
  resolvedViaSshG: true,
};

const CUSTOM_HOST: DiscoveredSshHost = {
  alias: "staging-vm",
  hostName: "198.51.100.14",
  user: "deploy",
  port: 2200,
  identityFiles: ["/Users/dev/.ssh/id_staging"],
  proxyJump: null,
  forwardAgent: null,
  sourceFile: "/Users/dev/.ssh/custom_config",
  resolvedViaSshG: false,
};

const PAIRED_DEV_BOX: PairedMachine = pairedMachine({
  machineId: "ssh-dev-box-1",
  name: "dev-box.internal",
  os: { family: "linux", version: "24.04" },
  version: "0.2.52",
  hasWindow: false,
  ssh: {
    target: "dev-box.internal",
    sshPort: 2222,
    identityFile: "/Users/dev/.ssh/id_ed25519",
    remotePort: 6768,
    configPath: null,
  },
});

function makeResult(overrides: Partial<DeployRemoteServeResult> = {}): DeployRemoteServeResult {
  return {
    status: "ready",
    target: "dev-box.internal",
    platform: { os: "linux", arch: "x86_64", targetTriple: "linux-x64" },
    binaryPath: "$HOME/.terminalx/bin/terminalx-serve-0.2.52",
    ownership: { kind: "managed", launcherId: "desktop-mac-1" },
    remotePort: 6768,
    localTunnelPort: null,
    remotePid: 9123,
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
    tunnelId: "tun-1",
    target: "dev-box.internal",
    localPort: 51234,
    remotePort: 6768,
    endpoint: "ws://127.0.0.1:51234/machine/1",
    healthUrl: "http://127.0.0.1:51234/health",
    pid: 4412,
    alive: true,
    health: { ok: true, statusCode: 200, version: "0.2.52", latencyMs: 14 },
    ...overrides,
  };
}

function makeHostKeyInspection(overrides: Partial<SshHostKeyInspection> = {}): SshHostKeyInspection {
  return {
    host: "10.0.1.20",
    port: 2222,
    known: true,
    changed: false,
    fingerprints: [
      {
        keyType: "ssh-ed25519",
        sha256: "SHA256:abcdef1234567890abcdef1234567890abcdef12345",
        rawKey: "AAAAC3NzaC1lZDI1NTE5AAAAIMockKeyData",
      },
    ],
    knownHostsLine: "[10.0.1.20]:2222 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockKeyData",
    remediationCommand: null,
    ...overrides,
  };
}

function makeFakeRpcClient(): WorkspaceRpcClient {
  const folder: MachineFolder = {
    name: "webapp",
    path: "/home/ubuntu/code/webapp",
    git: { branch: "main", github: true },
    projectId: null,
  };
  const addedProject: MachineProject = {
    projectId: "proj-webapp-1",
    name: "webapp",
    path: "/home/ubuntu/code/webapp",
    kind: "git",
    defaultBranch: "main",
    archived: false,
  };
  return {
    browseMachineFolders: vi.fn(async () => ({
      path: "/home/ubuntu/code",
      parent: "/home/ubuntu",
      home: "/home/ubuntu",
      truncated: false,
      entries: [folder],
    })),
    addMachineProject: vi.fn(async () => addedProject),
  } as unknown as WorkspaceRpcClient;
}

let discoveredByPath: Record<string, DiscoveredSshHost[]>;
let hostKeyHandler: (args: Record<string, unknown>) => Promise<SshHostKeyInspection> | SshHostKeyInspection;
let connectAndPairHandler: (args: Record<string, unknown>) => Promise<SshConnectAndPairResult> | SshConnectAndPairResult;
let tunnelStartHandler: (args: Record<string, unknown>) => Promise<SshTunnelStatus> | SshTunnelStatus;

beforeEach(() => {
  discoveredByPath = {
    default: [DEV_BOX, GPU_NODE],
    "/Users/dev/.ssh/custom_config": [CUSTOM_HOST],
  };
  hostKeyHandler = () => makeHostKeyInspection();
  connectAndPairHandler = (args) => {
    const req = (args.request ?? {}) as { target?: string };
    const target = req.target ?? "dev-box.internal";
    return {
      deploy: makeResult({ target }),
      tunnel: makeTunnel({ target }),
      machine: { ...PAIRED_DEV_BOX, name: target },
      fallbackToManualPair: false,
      fallbackReason: null,
    };
  };
  tunnelStartHandler = (args) => {
    const req = (args.request ?? {}) as { target?: string; remotePort?: number };
    return makeTunnel({
      target: req.target ?? "dev-box.internal",
      remotePort: req.remotePort ?? 6768,
    });
  };
  mocks.openFileDialog.mockReset().mockResolvedValue(null);
  mocks.refreshPairedMachines.mockReset().mockResolvedValue(undefined);
  mocks.startMachineSession.mockReset();
  mocks.connections = {};
  mocks.workspaceConnection.mockReset().mockResolvedValue(null);
  mocks.invoke.mockReset().mockImplementation(async (command: string, args: Record<string, unknown> = {}) => {
    if (command === "discover_ssh_hosts") {
      const options = args.options as { configPath?: string | null } | null | undefined;
      const key = options?.configPath ?? "default";
      return discoveredByPath[key] ?? [];
    }
    if (command === "inspect_ssh_host_key") {
      return hostKeyHandler(args);
    }
    if (command === "ssh_connect_and_pair") {
      return connectAndPairHandler(args);
    }
    if (command === "start_ssh_tunnel") {
      return tunnelStartHandler(args);
    }
    if (command === "stop_ssh_tunnel") {
      return true;
    }
    if (command === "copy_text") {
      return null;
    }
    throw new Error(`unexpected ${command}`);
  });
});

afterEach(cleanup);

describe("OpenSshHostDialog", () => {
  it("renders the modal header, subtitle, pill input, identity file field, Connect button, default config path, and SSH Config hosts", async () => {
    render(<OpenSshHostDialog open onOpenChange={vi.fn()} machineId="mac-1" />);

    const dialog = screen.getByRole("dialog", { name: "Open SSH host" });
    expect(within(dialog).getByText("Open SSH host")).toBeTruthy();
    expect(
      within(dialog).getByText("Any computer you can reach over SSH. TerminalX sets itself up there, then you pick a project on it."),
    ).toBeTruthy();

    const input = within(dialog).getByPlaceholderText("user@host:port") as HTMLInputElement;
    const keyInput = within(dialog).getByTestId("ssh-identity-file-input") as HTMLInputElement;
    const connectBtn = within(dialog).getByRole("button", { name: "Connect" }) as HTMLButtonElement;
    expect(connectBtn.disabled).toBe(true);
    expect(keyInput.value).toBe("");
    // A key and another config file are for the few hosts that need them: folded until asked for.
    expect(within(dialog).queryByRole("button", { name: "Browse..." })).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: /Key and config file/ }));
    expect(within(dialog).getByRole("button", { name: "Browse..." })).toBeTruthy();
    expect(within(dialog).getByTestId("ssh-config-path").textContent).toBe("~/.ssh/config (default)");
    expect(within(dialog).getByRole("button", { name: "Choose file…" })).toBeTruthy();

    const rows = await within(dialog).findAllByTestId("ssh-config-host-row");
    expect(rows.map((row) => within(row).getByTestId("ssh-config-host-name").textContent)).toEqual(["dev-box.internal", "gpu-cluster-east"]);
    expect(input.value).toBe("");
    const scroll = within(dialog).getByTestId("open-ssh-host-list-scroll");
    expect(scroll.className).toContain("max-h-[280px]");
    expect(scroll.className).toContain("overflow-y-auto");
    expect(scroll.parentElement?.className).not.toContain("flex-1");
  });

  it("shows inline host-key fingerprint confirmation for unknown hosts and connects only after Trust & Connect", async () => {
    hostKeyHandler = () =>
      makeHostKeyInspection({
        host: "203.0.113.10",
        port: 22,
        known: false,
        changed: false,
        fingerprints: [
          {
            keyType: "ssh-ed25519",
            sha256: "SHA256:FIRSTTIMEKEYFINGERPRINT1234567890",
            rawKey: "AAAAC3NzaC1lZDI1NTE5AAAAIFirstTime",
          },
        ],
      });

    render(<OpenSshHostDialog open onOpenChange={vi.fn()} machineId="mac-1" />);
    const dialog = screen.getByRole("dialog", { name: "Open SSH host" });
    fireEvent.change(within(dialog).getByPlaceholderText("user@host:port"), {
      target: { value: "root@203.0.113.10" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Connect" }));

    const confirmCard = await within(dialog).findByTestId("ssh-host-key-confirm");
    expect(confirmCard.textContent).toContain("ssh-ed25519");
    expect(confirmCard.textContent).toContain("SHA256:FIRSTTIMEKEYFINGERPRINT1234567890");
    // Must NOT connect until user explicitly clicks Trust & Connect!
    expect(mocks.invoke).not.toHaveBeenCalledWith("ssh_connect_and_pair", expect.anything());

    // Clicking Cancel dismisses without connecting
    fireEvent.click(within(confirmCard).getByRole("button", { name: "Cancel" }));
    expect(within(dialog).queryByTestId("ssh-host-key-confirm")).toBeNull();
    expect(mocks.invoke).not.toHaveBeenCalledWith("ssh_connect_and_pair", expect.anything());

    // Re-submit and click Trust & Connect
    fireEvent.click(within(dialog).getByRole("button", { name: "Connect" }));
    const confirmCardAgain = await within(dialog).findByTestId("ssh-host-key-confirm");
    fireEvent.click(within(confirmCardAgain).getByRole("button", { name: "Trust and connect" }));

    await waitFor(() =>
      expect(mocks.invoke).toHaveBeenCalledWith("ssh_connect_and_pair", {
        request: expect.objectContaining({
          target: "root@203.0.113.10",
          localPort: null,
          trustHostKey: {
            host: "203.0.113.10",
            port: 22,
            keyType: "ssh-ed25519",
            rawKey: "AAAAC3NzaC1lZDI1NTE5AAAAIFirstTime",
            expectedSha256: "SHA256:FIRSTTIMEKEYFINGERPRINT1234567890",
          },
        }),
      }),
    );
    expect(mocks.refreshPairedMachines).toHaveBeenCalled();
  });

  it("blocks connection with red warning and ssh-keygen -R command when host key has changed", async () => {
    hostKeyHandler = () =>
      makeHostKeyInspection({
        host: "10.0.1.20",
        port: 2222,
        known: true,
        changed: true,
        remediationCommand: "ssh-keygen -R [10.0.1.20]:2222",
      });

    render(<OpenSshHostDialog open onOpenChange={vi.fn()} machineId="mac-1" />);
    const dialog = screen.getByRole("dialog", { name: "Open SSH host" });
    const rows = await within(dialog).findAllByTestId("ssh-config-host-row");
    fireEvent.click(rows[0]);

    const warning = await within(dialog).findByTestId("ssh-host-key-changed");
    expect(warning.getAttribute("role")).toBe("alert");
    expect(warning.textContent).toContain("Remote host key has changed");
    expect(warning.textContent).toContain("ssh-keygen -R [10.0.1.20]:2222");
    expect(within(warning).queryByRole("button", { name: "Trust and connect" })).toBeNull();
    expect(mocks.invoke).not.toHaveBeenCalledWith("ssh_connect_and_pair", expect.anything());

    fireEvent.click(within(warning).getByRole("button", { name: "Copy remediation command" }));
    expect(await within(warning).findByRole("button", { name: "Remediation command copied" })).toBeTruthy();
    expect(mocks.invoke).toHaveBeenCalledWith("copy_text", { text: "ssh-keygen -R [10.0.1.20]:2222" });
  });

  it("auto-pairs with localPort: null, refreshes paired machines, transitions to AddMachineProjectDialog, and launches a session", async () => {
    const rpcClient = makeFakeRpcClient();
    mocks.workspaceConnection.mockResolvedValue({ client: rpcClient });
    const onOpenChange = vi.fn();
    const onPaired = vi.fn();

    render(
      <OpenSshHostDialog
        open
        onOpenChange={onOpenChange}
        machineId="mac-1"
        onPaired={onPaired}
      />,
    );

    const dialog = screen.getByRole("dialog", { name: "Open SSH host" });
    const rows = await within(dialog).findAllByTestId("ssh-config-host-row");
    fireEvent.click(rows[0]);

    await waitFor(() => expect(mocks.refreshPairedMachines).toHaveBeenCalled());
    expect(mocks.invoke).toHaveBeenCalledWith("ssh_connect_and_pair", {
      request: expect.objectContaining({
        target: "dev-box.internal",
        sshPort: 2222,
        identityFile: "/Users/dev/.ssh/id_ed25519",
        localPort: null,
        version: "0.2.52",
        launcherId: "desktop-mac-1",
        trustHostKey: null,
      }),
    });
    expect(onPaired).toHaveBeenCalledWith(expect.objectContaining({ machineId: "ssh-dev-box-1" }));

    // Automatically transitions into AddMachineProjectDialog for the newly paired VM
    const projectDialog = await screen.findByTestId("add-machine-project");
    expect(projectDialog.textContent).toContain("Add a project on dev-box.internal");

    const folderRow = await within(projectDialog).findByText("webapp");
    fireEvent.click(folderRow);
    fireEvent.click(within(projectDialog).getByRole("button", { name: "Add project" }));

    await waitFor(() =>
      expect(mocks.startMachineSession).toHaveBeenCalledWith("ssh-dev-box-1", "proj-webapp-1"),
    );
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("handles legacy fallbackToManualPair with active tunnel and 1-click Paste pairing code jump", async () => {
    connectAndPairHandler = () => ({
      deploy: makeResult({ status: "adopted", remoteVersion: "0.2.46" }),
      tunnel: makeTunnel({ localPort: 54321 }),
      machine: null,
      fallbackToManualPair: true,
      fallbackReason: "Remote terminalx-serve v0.2.46 does not support --ssh-accept.",
    });
    const onManualPair = vi.fn();
    render(
      <OpenSshHostDialog
        open
        onOpenChange={vi.fn()}
        machineId="mac-1"
        onManualPair={onManualPair}
      />,
    );

    const dialog = screen.getByRole("dialog", { name: "Open SSH host" });
    const rows = await within(dialog).findAllByTestId("ssh-config-host-row");
    fireEvent.click(rows[0]);

    const fallback = await within(dialog).findByTestId("open-ssh-manual-pair-fallback");
    expect(fallback.textContent).toContain("v0.2.46");
    expect(within(dialog).getByTestId("open-ssh-tunnel-status").textContent).toContain("127.0.0.1:54321 → :6768");

    fireEvent.click(within(fallback).getByTestId("ssh-manual-pair-button"));
    expect(onManualPair).toHaveBeenCalledTimes(1);
  });

  it("asks about an old copy before it opens the folders, and opens them after a Not now", async () => {
    localStorage.clear();
    connectAndPairHandler = () => ({
      deploy: makeResult({ status: "adopted", binaryPath: "/home/ubuntu/.terminalx/bin/terminalx-serve-0.2.82" }),
      tunnel: makeTunnel(),
      machine: { ...PAIRED_DEV_BOX, ssh: { target: "gpu-box", remotePort: 6768 } },
      fallbackToManualPair: false,
      fallbackReason: null,
    });
    const known = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (command: string, args: Record<string, unknown> = {}) =>
      command === "server_look" ? { look: { copies: [] }, way: { way: "restartNeeded", pid: 7, from: "0.2.82" }, newest: "0.2.83", noVersion: null } : known(command, args),
    );
    mocks.workspaceConnection.mockResolvedValue({ client: makeFakeRpcClient() });
    render(<OpenSshHostDialog open onOpenChange={vi.fn()} machineId="mac-1" />);
    fireEvent.change(screen.getByPlaceholderText("user@host:port"), { target: { value: "root@203.0.113.10" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    const question = await screen.findByRole("group", { name: /^Bring .* up to date\?$/ });
    expect(screen.queryByRole("dialog", { name: /folder|project/i })).toBeNull();
    fireEvent.click(within(question).getByRole("button", { name: "Not now" }));
    expect(await screen.findByRole("dialog", { name: /folder|project/i })).toBeTruthy();
    expect(mocks.invoke.mock.calls.some(([command]) => command === "server_bring_up")).toBe(false);
  });

  it("supports disconnecting an active tunnel cleanly", async () => {
    const onTunnelStopped = vi.fn();
    render(
      <OpenSshHostDialog
        open
        onOpenChange={vi.fn()}
        machineId="mac-1"
        onTunnelStopped={onTunnelStopped}
      />,
    );

    const dialog = screen.getByRole("dialog", { name: "Open SSH host" });
    const rows = await within(dialog).findAllByTestId("ssh-config-host-row");
    fireEvent.click(rows[0]);

    const tunnelBanner = await within(dialog).findByTestId("open-ssh-tunnel-status");
    expect(tunnelBanner.textContent).toContain("127.0.0.1:51234 → :6768");

    fireEvent.click(within(dialog).getByRole("button", { name: "Disconnect dev-box.internal" }));
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("stop_ssh_tunnel", { tunnelId: "tun-1" }));
    expect(onTunnelStopped).toHaveBeenCalledWith("tun-1");
    expect(within(dialog).queryByTestId("open-ssh-tunnel-status")).toBeNull();
  });

  it("supports manual identity file entry, Browse... picker, and custom SSH config file", async () => {
    mocks.openFileDialog.mockResolvedValueOnce("/Users/dev/.ssh/projectx");
    render(<OpenSshHostDialog open onOpenChange={vi.fn()} machineId="mac-1" />);

    const dialog = screen.getByRole("dialog", { name: "Open SSH host" });
    const input = within(dialog).getByPlaceholderText("user@host:port");
    const keyInput = within(dialog).getByTestId("ssh-identity-file-input") as HTMLInputElement;

    fireEvent.change(input, { target: { value: "root@203.0.113.10" } });
    fireEvent.change(keyInput, { target: { value: "~/.ssh/projectx" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Connect" }));

    await waitFor(() => expect(within(dialog).getByTestId("open-ssh-tunnel-status")).toBeTruthy());
    expect(mocks.invoke).toHaveBeenCalledWith("ssh_connect_and_pair", {
      request: expect.objectContaining({
        target: "root@203.0.113.10",
        sshPort: null,
        identityFile: "~/.ssh/projectx",
        localPort: null,
      }),
    });

    fireEvent.click(within(dialog).getByRole("button", { name: /Key and config file/ }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Browse..." }));
    await waitFor(() => expect(keyInput.value).toBe("/Users/dev/.ssh/projectx"));
    fireEvent.click(within(dialog).getByRole("button", { name: "Clear identity file" }));
    expect(keyInput.value).toBe("");
  });

  it("shows actionable install command copy and Retry button on needUpload fallback", async () => {
    let attempt = 0;
    connectAndPairHandler = () => {
      attempt += 1;
      if (attempt === 1) {
        return {
          deploy: makeResult({
            status: "needUpload",
            healthOk: false,
            remotePid: null,
            message: "download_failed",
          }),
          tunnel: null,
          machine: null,
          fallbackToManualPair: false,
          fallbackReason: null,
        };
      }
      return {
        deploy: makeResult({ status: "adopted", message: "Adopted existing terminalx-serve." }),
        tunnel: makeTunnel(),
        machine: PAIRED_DEV_BOX,
        fallbackToManualPair: false,
        fallbackReason: null,
      };
    };

    render(<OpenSshHostDialog open onOpenChange={vi.fn()} machineId="mac-1" />);
    const dialog = screen.getByRole("dialog", { name: "Open SSH host" });
    fireEvent.change(within(dialog).getByPlaceholderText("user@host:port"), { target: { value: "root@203.0.113.10" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Connect" }));

    const status = await within(dialog).findByTestId("open-ssh-connect-status");
    expect(status.getAttribute("data-connect-status")).toBe("needUpload");
    expect(status.textContent).toContain(INSTALL_COMMAND);

    fireEvent.click(within(status).getByRole("button", { name: "Copy install command" }));
    expect(await within(status).findByRole("button", { name: "Install command copied" })).toBeTruthy();

    fireEvent.click(within(status).getByRole("button", { name: "Retry" }));
    await waitFor(() =>
      expect(within(dialog).getByTestId("open-ssh-connect-status").getAttribute("data-connect-status")).toBe("adopted"),
    );
  });

  it("asks about a second legacy host after Not now was chosen for the first in the same dialog", async () => {
    localStorage.clear();
    const { resetOldCopiesForTests } = await import("@/lib/oldServerCopy");
    resetOldCopiesForTests();
    const lookedFor = (pid: number) => ({
      look: { copies: [{ path: "/home/dev/.terminalx/bin/terminalx-serve-0.2.82", version: "0.2.82", installed: "byTheApp", pid, current: false }] },
      way: { way: "restartNeeded", pid, from: "0.2.82" },
      newest: "0.2.83",
      noVersion: null,
    });
    connectAndPairHandler = (args) => {
      const req = (args.request ?? {}) as { target?: string };
      const target = req.target ?? "dev-box.internal";
      const isSecond = target === "gpu-cluster-east";
      return {
        deploy: makeResult({ status: "adopted", target, binaryPath: "/home/dev/.terminalx/bin/terminalx-serve-0.2.82" }),
        tunnel: makeTunnel({ target }),
        machine: pairedMachine({
          ...PAIRED_DEV_BOX,
          machineId: isSecond ? "ssh-gpu-2" : "ssh-dev-1",
          name: target,
          ssh: { ...PAIRED_DEV_BOX.ssh!, target },
        }),
        fallbackToManualPair: false,
        fallbackReason: null,
      };
    };
    const baseInvoke = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (command: string, args: Record<string, unknown> = {}) => {
      if (command === "server_look") {
        const server = args.server as { target?: string };
        return lookedFor(server?.target === "gpu-cluster-east" ? 444 : 333);
      }
      return baseInvoke(command, args);
    });

    render(<OpenSshHostDialog open onOpenChange={vi.fn()} machineId="mac-1" />);
    const dialog = screen.getByRole("dialog", { name: "Open SSH host" });
    const rows = await within(dialog).findAllByTestId("ssh-config-host-row");

    // Host A: shows old copy prompt, user clicks Not now.
    fireEvent.click(rows[0]);
    expect(await within(dialog).findByText("dev-box.internal was set up by an earlier version of this app.")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Not now" }));
    await waitFor(() => expect(within(dialog).queryByText("dev-box.internal was set up by an earlier version of this app.")).toBeNull());

    // Host B in the same dialog: must still show its own old copy prompt.
    fireEvent.click(rows[1]);
    expect(await within(dialog).findByText("gpu-cluster-east was set up by an earlier version of this app.")).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: "Bring it up to date" })).toBeTruthy();
    resetOldCopiesForTests();
    localStorage.clear();
  });

  it.each([
    [
      "says that it cannot be set up or started again while no release for servers is signed",
      "no_signed_release:there is no signed TerminalX for servers from 0.2.52 to 0.2.83",
      "TerminalX can't be set up or started again on this server yet. The version for servers that this app installs isn't out yet. Nothing was installed on your server, and servers where TerminalX is running go on as before. Try again later; you won't need a new version of the app for it.",
    ],
    [
      "does not say so when the look-up failed",
      "no_signed_release:list releases from https://api.github.com/repos: Connection refused",
      "no_signed_release:list releases from https://api.github.com/repos: Connection refused",
    ],
    [
      "shows a message it does not know whole",
      "serve_exited:could not open the store: the disk is full and nothing could be written to it",
      "serve_exited:could not open the store: the disk is full and nothing could be written to it",
    ],
  ])("%s", async (_, message, shown) => {
    connectAndPairHandler = () => ({
      deploy: makeResult({ status: "error", healthOk: false, remotePid: null, message }),
      tunnel: null,
      machine: null,
      fallbackToManualPair: false,
      fallbackReason: null,
    });
    render(<OpenSshHostDialog open onOpenChange={vi.fn()} machineId="mac-1" />);
    const dialog = screen.getByRole("dialog", { name: "Open SSH host" });
    fireEvent.change(within(dialog).getByPlaceholderText("user@host:port"), { target: { value: "root@203.0.113.10" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Connect" }));
    const text = await within(dialog).findByText(shown);
    expect(within(dialog).getByTestId("open-ssh-connect-status").getAttribute("data-connect-status")).toBe("error");
    expect(text.className).not.toContain("truncate");
  });

  it("validates targets, always passes localPort: null on builders, and formats config paths", () => {
    const req = buildConnectAndPairRequest(
      {
        rawInput: "root@203.0.113.10",
        target: "root@203.0.113.10",
        sshPort: null,
        identityFile: "~/.ssh/projectx",
        configPath: null,
        discoveredHost: null,
      },
      { version: "latest", launcherId: "desktop-mac-1" },
    );
    expect(req.localPort).toBeNull();
    expect(req.delivery).toEqual({
      strategy: "downloadWithUploadFallback",
      downloadUrlTemplate: "",
    });

    const tunnelReq = buildTunnelRequest(
      { target: "root@203.0.113.10", sshPort: 22, identityFile: null },
      { remotePort: 6768 },
    );
    expect(tunnelReq.localPort).toBeNull();

    const legacyReq = buildConnectRequest(
      {
        rawInput: "root@203.0.113.10",
        target: "root@203.0.113.10",
        sshPort: null,
        identityFile: "~/.ssh/projectx",
        configPath: null,
        discoveredHost: null,
      },
      { version: "latest", launcherId: "desktop-mac-1" },
    );
    expect(legacyReq.identityFile).toBe("~/.ssh/projectx");

    expect(parseSshHostTarget("ubuntu@10.0.0.4:2222")).toEqual({
      user: "ubuntu",
      host: "10.0.0.4",
      port: 2222,
      target: "ubuntu@10.0.0.4",
    });
    expect(parseSshHostTarget("-oProxyCommand=bad")).toBeNull();
    expect(shortSshConfigPath(null)).toBe("~/.ssh/config (default)");
    expect(shortSshConfigPath("/Users/alex/.ssh/work")).toBe("~/.ssh/work");
  });

  it("warns upfront when connecting as root and after connect when the remote host reports root", async () => {
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "discover_ssh_hosts") return [DEV_BOX];
      if (cmd === "inspect_ssh_host_key") {
        return {
          host: "203.0.113.10",
          port: 22,
          known: true,
          changed: false,
          fingerprints: [],
        } satisfies SshHostKeyInspection;
      }
      if (cmd === "ssh_connect_and_pair") {
        return {
          deploy: makeResult({ target: "root@203.0.113.10", remoteUser: "root", remoteIsRoot: true }),
          tunnel: null,
          machine: pairedMachine({
            machineId: "ssh-root-1",
            name: "root-vps",
            runsAs: { user: "root", root: true, passwordlessSudo: null, claudeRootFallback: "auto" },
          }),
          fallbackToManualPair: false,
          fallbackReason: null,
        } satisfies SshConnectAndPairResult;
      }
      throw new Error(`unexpected ${cmd}`);
    });

    render(<OpenSshHostDialog open onOpenChange={vi.fn()} />);
    const input = await screen.findByLabelText("SSH host");
    expect(screen.queryByTestId("open-ssh-root-notice")).toBeNull();

    fireEvent.change(input, { target: { value: "root@203.0.113.10" } });
    const notice = screen.getByTestId("open-ssh-root-notice");
    expect(notice.textContent).toContain("Claude Code won’t use Full access as root");
    fireEvent.click(screen.getByTestId("open-ssh-root-notice-toggle"));
    expect(screen.getByTestId("open-ssh-root-notice-guide").textContent).toContain("dev@203.0.113.10");

    fireEvent.change(input, { target: { value: "dev@203.0.113.10" } });
    expect(screen.queryByTestId("open-ssh-root-notice")).toBeNull();

    fireEvent.change(input, { target: { value: "root@203.0.113.10" } });
    fireEvent.submit(input.closest("form")!);

    const afterNotice = await screen.findByTestId("open-ssh-connected-root-notice");
    expect(afterNotice.textContent).toContain("Claude Code won’t use Full access as root");
  });
});
