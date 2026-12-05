import "@testing-library/dom";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SshTunnelStatus } from "@/lib/api";
import type { DeployRemoteServeResult, DiscoveredSshHost } from "@/lib/sshFleet";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  getVersion: vi.fn(async () => "0.2.52"),
  openFileDialog: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@tauri-apps/api/app", () => ({ getVersion: mocks.getVersion }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: mocks.openFileDialog }));
vi.mock("@/icons", () => new Proxy({}, {
  has: () => true,
  get: (_, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : prop === "__esModule" ? true : (props: Record<string, unknown>) => <svg {...props} />),
}));

import { INSTALL_COMMAND } from "./HeadlessServerTab";
import {
  OpenSshHostDialog,
  buildConnectRequest,
  parseSshHostTarget,
  shortSshConfigPath,
} from "./OpenSshHostDialog";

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

let discoveredByPath: Record<string, DiscoveredSshHost[]>;
let deployHandler: (args: Record<string, unknown>) => Promise<DeployRemoteServeResult> | DeployRemoteServeResult;
let tunnelStartHandler: (args: Record<string, unknown>) => Promise<SshTunnelStatus> | SshTunnelStatus;

beforeEach(() => {
  discoveredByPath = {
    default: [DEV_BOX, GPU_NODE],
    "/Users/dev/.ssh/custom_config": [CUSTOM_HOST],
  };
  deployHandler = () => makeResult();
  tunnelStartHandler = (args) => {
    const req = (args.request ?? {}) as { target?: string; remotePort?: number };
    return makeTunnel({
      target: req.target ?? "dev-box.internal",
      remotePort: req.remotePort ?? 6768,
    });
  };
  mocks.openFileDialog.mockReset().mockResolvedValue(null);
  mocks.invoke.mockReset().mockImplementation(async (command: string, args: Record<string, unknown> = {}) => {
    if (command === "discover_ssh_hosts") {
      const options = args.options as { configPath?: string | null } | null | undefined;
      const key = options?.configPath ?? "default";
      return discoveredByPath[key] ?? [];
    }
    if (command === "deploy_remote_serve") {
      return deployHandler(args);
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

    const dialog = screen.getByRole("dialog", { name: "Open SSH Host" });
    expect(within(dialog).getByText("Open SSH Host")).toBeTruthy();
    expect(
      within(dialog).getByText("Enter [user@]host[:port], or pick a host from your SSH config. Then create the project in its window."),
    ).toBeTruthy();

    const input = within(dialog).getByPlaceholderText("user@host:port") as HTMLInputElement;
    const keyInput = within(dialog).getByTestId("ssh-identity-file-input") as HTMLInputElement;
    const connectBtn = within(dialog).getByRole("button", { name: "Connect" }) as HTMLButtonElement;
    expect(connectBtn.disabled).toBe(true);
    expect(keyInput.value).toBe("");
    expect(within(dialog).getByRole("button", { name: "Browse..." })).toBeTruthy();
    expect(within(dialog).getByTestId("ssh-config-path").textContent).toBe("~/.ssh/config (default)");
    expect(within(dialog).getByRole("button", { name: "Choose File..." })).toBeTruthy();

    const rows = await within(dialog).findAllByTestId("ssh-config-host-row");
    expect(rows.map((row) => row.textContent)).toEqual(["dev-box.internal", "gpu-cluster-east"]);
    expect(rows[0].querySelector("svg")).not.toBeNull();
    expect(input.value).toBe("");
    // Keep the scroll container block-sized (no flex-1/min-h-0 collapse inside h-fit DialogContent in WKWebView).
    const scroll = within(dialog).getByTestId("open-ssh-host-list-scroll");
    expect(scroll.className).toContain("max-h-[280px]");
    expect(scroll.className).toContain("overflow-y-auto");
    expect(scroll.parentElement?.className).not.toContain("flex-1");
  });

  it("populates input & identity file, deploys with backend release resolution, opens tunnel, and disconnects cleanly", async () => {
    const onConnected = vi.fn();
    const onTunnelStopped = vi.fn();
    render(
      <OpenSshHostDialog
        open
        onOpenChange={vi.fn()}
        machineId="mac-1"
        onConnected={onConnected}
        onTunnelStopped={onTunnelStopped}
      />,
    );

    const dialog = screen.getByRole("dialog", { name: "Open SSH Host" });
    const rows = await within(dialog).findAllByTestId("ssh-config-host-row");
    fireEvent.click(rows[0]);

    const input = within(dialog).getByPlaceholderText("user@host:port") as HTMLInputElement;
    const keyInput = within(dialog).getByTestId("ssh-identity-file-input") as HTMLInputElement;
    expect(input.value).toBe("dev-box.internal");
    expect(keyInput.value).toBe("/Users/dev/.ssh/id_ed25519");

    await waitFor(() =>
      expect(within(dialog).getByTestId("open-ssh-connect-status").getAttribute("data-connect-status")).toBe("ready"),
    );
    expect(mocks.invoke).toHaveBeenCalledWith("deploy_remote_serve", {
      request: expect.objectContaining({
        target: "dev-box.internal",
        sshPort: 2222,
        identityFile: "/Users/dev/.ssh/id_ed25519",
        version: "0.2.52",
        launcherId: "desktop-mac-1",
        delivery: {
          strategy: "downloadWithUploadFallback",
          downloadUrlTemplate: "",
        },
      }),
    });
    expect(mocks.invoke).toHaveBeenCalledWith("start_ssh_tunnel", {
      request: {
        target: "dev-box.internal",
        sshPort: 2222,
        identityFile: "/Users/dev/.ssh/id_ed25519",
        remotePort: 6768,
        localPort: null,
      },
    });
    const tunnelBanner = within(dialog).getByTestId("open-ssh-tunnel-status");
    expect(tunnelBanner.textContent).toContain("127.0.0.1:51234 → :6768");
    expect(tunnelBanner.textContent).toContain("Healthy (14ms)");
    expect(tunnelBanner.textContent).toContain("ws://127.0.0.1:51234/machine/1");
    expect(onConnected).toHaveBeenCalledWith(
      expect.objectContaining({ status: "ready", localTunnelPort: 51234 }),
      expect.objectContaining({ target: "dev-box.internal", identityFile: "/Users/dev/.ssh/id_ed25519" }),
      expect.objectContaining({ tunnelId: "tun-1", localPort: 51234 }),
    );

    fireEvent.click(within(dialog).getByRole("button", { name: "Disconnect dev-box.internal" }));
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("stop_ssh_tunnel", { tunnelId: "tun-1" }));
    expect(onTunnelStopped).toHaveBeenCalledWith("tun-1");
    expect(within(dialog).queryByTestId("open-ssh-tunnel-status")).toBeNull();
  });

  it("supports manual identity file entry and Browse... picker for ad-hoc user@host targets", async () => {
    mocks.openFileDialog.mockResolvedValueOnce("/Users/dev/.ssh/projectx");
    render(<OpenSshHostDialog open onOpenChange={vi.fn()} machineId="mac-1" />);

    const dialog = screen.getByRole("dialog", { name: "Open SSH Host" });
    const input = within(dialog).getByPlaceholderText("user@host:port");
    const keyInput = within(dialog).getByTestId("ssh-identity-file-input") as HTMLInputElement;

    // 1. Typing ~/.ssh/projectx passes it to both deploy and tunnel commands
    fireEvent.change(input, { target: { value: "root@37.27.224.90" } });
    fireEvent.change(keyInput, { target: { value: "~/.ssh/projectx" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Connect" }));

    await waitFor(() =>
      expect(within(dialog).getByTestId("open-ssh-tunnel-status")).toBeTruthy(),
    );
    expect(mocks.invoke).toHaveBeenCalledWith("deploy_remote_serve", {
      request: expect.objectContaining({
        target: "root@37.27.224.90",
        sshPort: null,
        identityFile: "~/.ssh/projectx",
        delivery: {
          strategy: "downloadWithUploadFallback",
          downloadUrlTemplate: "",
        },
      }),
    });
    expect(mocks.invoke).toHaveBeenCalledWith("start_ssh_tunnel", {
      request: {
        target: "root@37.27.224.90",
        sshPort: null,
        identityFile: "~/.ssh/projectx",
        remotePort: 6768,
        localPort: null,
      },
    });

    // 2. Picking via Browse... updates identity file and Clear empties it
    fireEvent.click(within(dialog).getByRole("button", { name: "Browse..." }));
    await waitFor(() => expect(keyInput.value).toBe("/Users/dev/.ssh/projectx"));
    fireEvent.click(within(dialog).getByRole("button", { name: "Clear identity file" }));
    expect(keyInput.value).toBe("");
  });

  it("pre-fills identity file when typing a known SSH config alias and respects manual override", async () => {
    render(<OpenSshHostDialog open onOpenChange={vi.fn()} machineId="mac-1" />);

    const dialog = screen.getByRole("dialog", { name: "Open SSH Host" });
    await within(dialog).findAllByTestId("ssh-config-host-row");

    const input = within(dialog).getByPlaceholderText("user@host:port");
    const keyInput = within(dialog).getByTestId("ssh-identity-file-input") as HTMLInputElement;

    fireEvent.change(input, { target: { value: "dev-box.internal" } });
    expect(keyInput.value).toBe("/Users/dev/.ssh/id_ed25519");

    // Manual edit overrides the config's identityFile
    fireEvent.change(keyInput, { target: { value: "~/.ssh/custom_override" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Connect" }));

    await waitFor(() =>
      expect(mocks.invoke).toHaveBeenCalledWith("deploy_remote_serve", {
        request: expect.objectContaining({
          target: "dev-box.internal",
          identityFile: "~/.ssh/custom_override",
        }),
      }),
    );
  });

  it("connects to a manual user@host:port entry without identity file and rejects invalid targets cleanly", async () => {
    render(<OpenSshHostDialog open onOpenChange={vi.fn()} machineId="mac-1" />);

    const dialog = screen.getByRole("dialog", { name: "Open SSH Host" });
    const input = within(dialog).getByPlaceholderText("user@host:port");

    // Invalid target (bad port) shows a validation error without calling backend
    fireEvent.change(input, { target: { value: "ubuntu@10.0.0.5:99999" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Connect" }));
    expect(within(dialog).getByRole("alert").textContent).toContain("[user@]host[:port]");
    expect(mocks.invoke).not.toHaveBeenCalledWith("deploy_remote_serve", expect.anything());

    // Valid manual entry connects with parsed target and port
    fireEvent.change(input, { target: { value: "ubuntu@10.0.0.5:2202" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Connect" }));

    await waitFor(() =>
      expect(within(dialog).getByTestId("open-ssh-connect-status").getAttribute("data-connect-status")).toBe("ready"),
    );
    expect(mocks.invoke).toHaveBeenCalledWith("deploy_remote_serve", {
      request: expect.objectContaining({
        target: "ubuntu@10.0.0.5",
        sshPort: 2202,
        identityFile: null,
      }),
    });
  });

  it("shows actionable install command copy and Retry button on NEED_UPLOAD fallback", async () => {
    let attempt = 0;
    deployHandler = () => {
      attempt += 1;
      if (attempt === 1) {
        return makeResult({
          status: "needUpload",
          healthOk: false,
          remotePid: null,
          message: "download_failed",
        });
      }
      return makeResult({ status: "adopted", message: "Adopted existing terminalx-serve." });
    };

    render(<OpenSshHostDialog open onOpenChange={vi.fn()} machineId="mac-1" />);

    const dialog = screen.getByRole("dialog", { name: "Open SSH Host" });
    fireEvent.change(within(dialog).getByPlaceholderText("user@host:port"), { target: { value: "root@37.27.224.90" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Connect" }));

    const status = await within(dialog).findByTestId("open-ssh-connect-status");
    expect(status.getAttribute("data-connect-status")).toBe("needUpload");
    expect(status.textContent).toContain(INSTALL_COMMAND);
    expect(mocks.invoke).not.toHaveBeenCalledWith("start_ssh_tunnel", expect.anything());

    fireEvent.click(within(status).getByRole("button", { name: "Copy install command" }));
    expect(await within(status).findByRole("button", { name: "Install command copied" })).toBeTruthy();
    expect(mocks.invoke).toHaveBeenCalledWith("copy_text", { text: INSTALL_COMMAND });

    fireEvent.click(within(status).getByRole("button", { name: "Retry" }));
    await waitFor(() =>
      expect(within(dialog).getByTestId("open-ssh-connect-status").getAttribute("data-connect-status")).toBe("adopted"),
    );
    expect(mocks.invoke).toHaveBeenCalledWith("start_ssh_tunnel", expect.anything());
  });

  it("surfaces tunnel failure with Retry tunnel button when deploy succeeds but tunnel fails", async () => {
    let tunnelAttempt = 0;
    tunnelStartHandler = () => {
      tunnelAttempt += 1;
      if (tunnelAttempt === 1) throw new Error("ExitOnForwardFailure: port forwarding failed");
      return makeTunnel({ target: "root@37.27.224.90", localPort: 54321 });
    };

    render(<OpenSshHostDialog open onOpenChange={vi.fn()} machineId="mac-1" />);
    const dialog = screen.getByRole("dialog", { name: "Open SSH Host" });
    fireEvent.change(within(dialog).getByPlaceholderText("user@host:port"), { target: { value: "root@37.27.224.90" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Connect" }));

    const alert = await within(dialog).findByRole("alert");
    expect(alert.textContent).toContain("SSH tunnel failed: ExitOnForwardFailure");

    fireEvent.click(within(alert).getByRole("button", { name: "Retry tunnel" }));
    const tunnelBanner = await within(dialog).findByTestId("open-ssh-tunnel-status");
    expect(tunnelBanner.textContent).toContain("127.0.0.1:54321 → :6768");
  });

  it("lets the user pick a custom SSH config file via Choose File..., reloads hosts, and resets to default", async () => {
    mocks.openFileDialog.mockResolvedValueOnce("/Users/dev/.ssh/custom_config");
    render(<OpenSshHostDialog open onOpenChange={vi.fn()} machineId="mac-1" />);

    const dialog = screen.getByRole("dialog", { name: "Open SSH Host" });
    await within(dialog).findAllByTestId("ssh-config-host-row");

    fireEvent.click(within(dialog).getByRole("button", { name: "Choose File..." }));

    await waitFor(() =>
      expect(within(dialog).getByTestId("ssh-config-path").textContent).toBe("~/.ssh/custom_config"),
    );
    await waitFor(() =>
      expect(within(dialog).getAllByTestId("ssh-config-host-row").map((row) => row.textContent)).toEqual(["staging-vm"]),
    );
    const customRows = within(dialog).getAllByTestId("ssh-config-host-row");
    expect(mocks.invoke).toHaveBeenCalledWith("discover_ssh_hosts", {
      options: { configPath: "/Users/dev/.ssh/custom_config" },
    });

    // Clicking a host from a custom config resolves user@hostName + port directly
    fireEvent.click(customRows[0]);
    await waitFor(() =>
      expect(mocks.invoke).toHaveBeenCalledWith("deploy_remote_serve", {
        request: expect.objectContaining({
          target: "deploy@198.51.100.14",
          sshPort: 2200,
          identityFile: "/Users/dev/.ssh/id_staging",
        }),
      }),
    );

    // Resetting back to default restores ~/.ssh/config
    fireEvent.click(within(dialog).getByRole("button", { name: "Use default" }));
    await waitFor(() =>
      expect(within(dialog).getByTestId("ssh-config-path").textContent).toBe("~/.ssh/config (default)"),
    );
    await waitFor(() =>
      expect(within(dialog).getAllByTestId("ssh-config-host-row").map((row) => row.textContent)).toEqual([
        "dev-box.internal",
        "gpu-cluster-east",
      ]),
    );
  });

  it("shows empty state when no SSH hosts are found and surfaces connection errors", async () => {
    discoveredByPath.default = [];
    deployHandler = () => {
      throw new Error("Permission denied (publickey).");
    };
    render(<OpenSshHostDialog open onOpenChange={vi.fn()} />);

    const dialog = screen.getByRole("dialog", { name: "Open SSH Host" });
    expect(await within(dialog).findByTestId("open-ssh-host-empty")).toBeTruthy();

    fireEvent.change(within(dialog).getByPlaceholderText("user@host:port"), { target: { value: "ops@example.com" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Connect" }));

    const alert = await within(dialog).findByRole("alert");
    expect(alert.textContent).toContain("Permission denied (publickey).");
  });

  it("calls onOpenChange(false) when the close button is clicked", () => {
    const onOpenChange = vi.fn();
    render(<OpenSshHostDialog open onOpenChange={onOpenChange} />);

    const dialog = screen.getByRole("dialog", { name: "Open SSH Host" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("builds deploy requests with empty downloadUrlTemplate by default and parses SSH target strings accurately", () => {
    const req = buildConnectRequest(
      {
        rawInput: "root@37.27.224.90",
        target: "root@37.27.224.90",
        sshPort: null,
        identityFile: "~/.ssh/projectx",
        configPath: null,
        discoveredHost: null,
      },
      { version: "latest", launcherId: "desktop-mac-1" },
    );
    expect(req.delivery).toEqual({
      strategy: "downloadWithUploadFallback",
      downloadUrlTemplate: "",
    });
    expect(req.identityFile).toBe("~/.ssh/projectx");

    expect(parseSshHostTarget("ubuntu@10.0.0.4:2222")).toEqual({
      user: "ubuntu",
      host: "10.0.0.4",
      port: 2222,
      target: "ubuntu@10.0.0.4",
    });
    expect(parseSshHostTarget("ssh://root@example.com:2200/")).toEqual({
      user: "root",
      host: "example.com",
      port: 2200,
      target: "root@example.com",
    });
    expect(parseSshHostTarget("dev@[2001:db8::1]:2222")).toEqual({
      user: "dev",
      host: "2001:db8::1",
      port: 2222,
      target: "dev@2001:db8::1",
    });
    expect(parseSshHostTarget("my-alias")).toEqual({
      user: null,
      host: "my-alias",
      port: null,
      target: "my-alias",
    });
    expect(parseSshHostTarget("")).toBeNull();
    expect(parseSshHostTarget("-oProxyCommand=bad")).toBeNull();
    expect(parseSshHostTarget("host:0")).toBeNull();
    expect(parseSshHostTarget("host:70000")).toBeNull();

    expect(shortSshConfigPath(null)).toBe("~/.ssh/config (default)");
    expect(shortSshConfigPath("/Users/alex/.ssh/work")).toBe("~/.ssh/work");
    expect(shortSshConfigPath("/home/alex/.ssh/work")).toBe("~/.ssh/work");
    expect(shortSshConfigPath("/etc/ssh/custom_config")).toBe("/etc/ssh/custom_config");
  });
});
