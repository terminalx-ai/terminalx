import "@testing-library/dom";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

import { OpenSshHostDialog, parseSshHostTarget, shortSshConfigPath } from "./OpenSshHostDialog";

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
    platform: { os: "linux", arch: "x86_64", targetTriple: "x86_64-unknown-linux-musl" },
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

let discoveredByPath: Record<string, DiscoveredSshHost[]>;
let deployHandler: (args: Record<string, unknown>) => Promise<DeployRemoteServeResult> | DeployRemoteServeResult;

beforeEach(() => {
  discoveredByPath = {
    default: [DEV_BOX, GPU_NODE],
    "/Users/dev/.ssh/custom_config": [CUSTOM_HOST],
  };
  deployHandler = () => makeResult();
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
    throw new Error(`unexpected ${command}`);
  });
});

afterEach(cleanup);

describe("OpenSshHostDialog", () => {
  it("renders the modal header, subtitle, pill input, Connect button, default config path, and SSH Config hosts", async () => {
    render(<OpenSshHostDialog open onOpenChange={vi.fn()} machineId="mac-1" />);

    const dialog = screen.getByRole("dialog", { name: "Open SSH Host" });
    expect(within(dialog).getByText("Open SSH Host")).toBeTruthy();
    expect(
      within(dialog).getByText("Enter [user@]host[:port], or pick a host from your SSH config. Then create the project in its window."),
    ).toBeTruthy();

    const input = within(dialog).getByPlaceholderText("user@host:port") as HTMLInputElement;
    const connectBtn = within(dialog).getByRole("button", { name: "Connect" }) as HTMLButtonElement;
    expect(connectBtn.disabled).toBe(true);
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

  it("populates the input and connects cleanly when a host row is clicked", async () => {
    const onConnected = vi.fn();
    render(<OpenSshHostDialog open onOpenChange={vi.fn()} machineId="mac-1" onConnected={onConnected} />);

    const dialog = screen.getByRole("dialog", { name: "Open SSH Host" });
    const rows = await within(dialog).findAllByTestId("ssh-config-host-row");
    fireEvent.click(rows[0]);

    const input = within(dialog).getByPlaceholderText("user@host:port") as HTMLInputElement;
    expect(input.value).toBe("dev-box.internal");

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
      }),
    });
    expect(onConnected).toHaveBeenCalledOnce();
  });

  it("connects to a manual user@host:port entry and rejects invalid targets cleanly", async () => {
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

  it("parses SSH target strings and formats config paths accurately", () => {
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
