import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AccountStatus } from "@/lib/api";
import {
  DEFAULT_MCP_GATEWAY_ENDPOINT_URL,
  DEFAULT_MCP_GATEWAY_SERVER_NAME,
  validateGatewayEndpointUrl,
  validateGatewayServerName,
  type McpGatewayConfigView,
  type McpGatewayTestResult,
} from "@/lib/mcpGateway";
import { McpGatewaySettings } from "./McpGatewaySettings";
import { McpSettings } from "./McpSettings";

const { invoke, calls, accountState } = vi.hoisted(() => ({
  invoke: vi.fn(),
  calls: [] as [string, unknown][],
  accountState: {
    status: { state: "signed-out" } as AccountStatus,
  },
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@/lib/account", () => ({
  getAccount: () => accountState,
  useAccount: () => accountState,
  subscribeAccount: () => () => {},
}));
vi.mock("@/lib/settingsFile", () => ({
  useSettingsFile: () => ({ revision: 0, error: null, file: null }),
}));
vi.mock("@/lib/errorToasts", () => ({ showError: vi.fn() }));
vi.mock("@/lib/api", () => ({ errorMessage: (e: unknown) => String(e) }));

function makeView(overrides: Partial<McpGatewayConfigView["config"]> = {}, extra: Partial<McpGatewayConfigView> = {}): McpGatewayConfigView {
  return {
    config: {
      enabled: false,
      mode: "local",
      endpointUrl: DEFAULT_MCP_GATEWAY_ENDPOINT_URL,
      serverName: DEFAULT_MCP_GATEWAY_SERVER_NAME,
      defaultProfile: null,
      projectProfiles: {},
      accountProfiles: {},
      ...overrides,
    },
    hasDefaultToken: false,
    profileTokens: {},
    ...extra,
  };
}

let currentView: McpGatewayConfigView;
let testResponse: McpGatewayTestResult;

beforeEach(() => {
  accountState.status = { state: "signed-out" } as AccountStatus;
  currentView = makeView();
  testResponse = {
    status: "connected",
    endpointUrl: DEFAULT_MCP_GATEWAY_ENDPOINT_URL,
    profile: null,
    detail: "Connected to executor.sh (1.0.0).",
    latencyMs: 14,
    serverName: "executor.sh",
    serverVersion: "1.0.0",
  };
  invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
    calls.push([command, args]);
    switch (command) {
      case "mcp_gateway_get_config":
        return currentView;
      case "mcp_gateway_save_config": {
        const next = (args as { config: McpGatewayConfigView["config"] }).config;
        currentView = { ...currentView, config: next };
        return currentView;
      }
      case "mcp_gateway_set_token": {
        const profile = (args as { profile?: string | null }).profile;
        if (profile) {
          currentView = {
            ...currentView,
            profileTokens: { ...currentView.profileTokens, [profile]: true },
          };
        } else {
          currentView = { ...currentView, hasDefaultToken: true };
        }
        return currentView;
      }
      case "mcp_gateway_clear_token": {
        const profile = (args as { profile?: string | null }).profile;
        if (profile) {
          currentView = {
            ...currentView,
            profileTokens: { ...currentView.profileTokens, [profile]: false },
          };
        } else {
          currentView = { ...currentView, hasDefaultToken: false };
        }
        return currentView;
      }
      case "mcp_gateway_test_connection":
        return testResponse;
      case "mcp_servers":
        return { servers: [], callbackUrl: "http://127.0.0.1:47219/mcp/oauth/callback", problems: [] };
      default:
        return currentView;
    }
  });
});

afterEach(() => {
  cleanup();
  calls.length = 0;
  vi.clearAllMocks();
});

describe("MCP Gateway client validation", () => {
  it("rejects reserved server aliases and allows valid aliases", () => {
    expect(validateGatewayServerName("executor")).toBeNull();
    expect(validateGatewayServerName("my-gateway_1")).toBeNull();
    for (const reserved of ["terminalx", "TerminalX", "computer", "guest_computer", "cloud_browser", "cloud_browser_123"]) {
      expect(validateGatewayServerName(reserved)).toBeTruthy();
    }
  });

  it("enforces loopback/https rules and rejects embedded credentials", () => {
    expect(validateGatewayEndpointUrl("http://127.0.0.1:4788/mcp", "local")).toBeNull();
    expect(validateGatewayEndpointUrl("http://localhost:4788/mcp", "local")).toBeNull();
    expect(validateGatewayEndpointUrl("https://gw.example.com/mcp", "cloud")).toBeNull();
    expect(validateGatewayEndpointUrl("http://gw.example.com/mcp", "local")).toBeTruthy();
    expect(validateGatewayEndpointUrl("http://127.0.0.1:4788/mcp", "self_hosted")).toBeTruthy();
    expect(validateGatewayEndpointUrl("http://127.0.0.1:4788/mcp", "cloud")).toBeTruthy();
    expect(validateGatewayEndpointUrl("https://user:pass@gw.example.com/mcp", "cloud")).toBeTruthy();
  });
});

describe("McpGatewaySettings", () => {
  it("starts collapsed when disabled and expands smoothly when toggled on", async () => {
    const { container } = render(<McpGatewaySettings />);
    const toggle = await screen.findByRole("switch", { name: "Enable Executor MCP Gateway" });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(screen.getByText("Off")).toBeTruthy();
    const details = container.querySelector("details") as HTMLDetailsElement;
    expect(details.open).toBe(false);
    expect(screen.getByText("Configure…")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Test connection" })).toBeNull();

    fireEvent.click(toggle);
    await waitFor(() =>
      expect(calls).toContainEqual([
        "mcp_gateway_save_config",
        { config: expect.objectContaining({ enabled: true, serverName: "executor" }) },
      ]),
    );
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(screen.getByText("Enabled")).toBeTruthy();
    expect(details.open).toBe(true);
    expect(screen.getByRole("button", { name: "Test connection" })).toBeTruthy();
  });

  it("saves and clears OS Keychain tokens and keys placeholder off selected profile", async () => {
    currentView = makeView({ enabled: true, defaultProfile: "work" }, { hasDefaultToken: true, profileTokens: { work: false } });
    render(<McpGatewaySettings />);
    const tokenField = (await screen.findByLabelText("Gateway bearer token")) as HTMLInputElement;
    expect(tokenField.type).toBe("password");
    expect(tokenField.placeholder).toBe("Saved · paste to replace");

    // Switching token profile to one without a dedicated token updates placeholder
    const profileField = screen.getByLabelText("Token profile");
    fireEvent.change(profileField, { target: { value: "work" } });
    expect(tokenField.placeholder).toBe("Paste bearer token");

    fireEvent.change(tokenField, { target: { value: "exec_work_secret" } });
    fireEvent.click(screen.getByRole("button", { name: "Save token" }));

    await waitFor(() =>
      expect(calls).toContainEqual([
        "mcp_gateway_set_token",
        { profile: "work", token: "exec_work_secret" },
      ]),
    );
    expect(tokenField.value).toBe("");
    expect(tokenField.placeholder).toBe("Saved · paste to replace");

    const clearWorkBtn = screen.getByRole("button", { name: "Clear token for work" });
    expect(clearWorkBtn.className).toContain("focus-visible:ring-2");
    fireEvent.click(clearWorkBtn);
    await waitFor(() =>
      expect(calls).toContainEqual(["mcp_gateway_clear_token", { profile: "work" }]),
    );

    fireEvent.click(screen.getByRole("button", { name: "Clear default" }));
    await waitFor(() =>
      expect(calls).toContainEqual(["mcp_gateway_clear_token", { profile: null }]),
    );
    expect(screen.getByText(/Default token: Not set/)).toBeTruthy();
  });

  it("validates reserved server names inline and tests gateway connectivity", async () => {
    currentView = makeView({ enabled: true });
    render(<McpGatewaySettings />);
    const serverInput = await screen.findByLabelText("Gateway server name");
    fireEvent.change(serverInput, { target: { value: "terminalx" } });
    expect(screen.getByText(/reserved by TerminalX/i)).toBeTruthy();
    expect((screen.getByRole("button", { name: "Save changes" }) as HTMLButtonElement).disabled).toBe(true);

    fireEvent.change(serverInput, { target: { value: "executor_custom" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() =>
      expect(calls).toContainEqual([
        "mcp_gateway_save_config",
        { config: expect.objectContaining({ serverName: "executor_custom" }) },
      ]),
    );

    fireEvent.click(screen.getByRole("button", { name: "Test connection" }));
    expect(await screen.findByText("Connected to executor.sh (1.0.0).")).toBeTruthy();
    expect(screen.getByText("14 ms")).toBeTruthy();
  });

  it("adds and removes per-project and per-account overrides", async () => {
    currentView = makeView({ enabled: true });
    render(<McpGatewaySettings />);
    await screen.findByRole("switch", { name: "Enable Executor MCP Gateway" });

    fireEvent.change(screen.getByLabelText("Project overrides Project path"), {
      target: { value: "/Users/dev/my-repo" },
    });
    fireEvent.change(screen.getByLabelText("Project overrides profile"), {
      target: { value: "repo-prof" },
    });
    const addButtons = screen.getAllByRole("button", { name: "Add" });
    fireEvent.click(addButtons[0]);

    await waitFor(() =>
      expect(calls).toContainEqual([
        "mcp_gateway_save_config",
        {
          config: expect.objectContaining({
            projectProfiles: {
              "/Users/dev/my-repo": { enabled: true, profile: "repo-prof" },
            },
          }),
        },
      ]),
    );
    expect(screen.getByText("/Users/dev/my-repo")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Remove project overrides for /Users/dev/my-repo" }));
    await waitFor(() =>
      expect(calls).toContainEqual([
        "mcp_gateway_save_config",
        { config: expect.objectContaining({ projectProfiles: {} }) },
      ]),
    );
  });
});

describe("McpSettings ungating", () => {
  it("shows MCP Gateway when signed out while keeping org-shared MCP servers gated", async () => {
    accountState.status = { state: "signed-out" } as AccountStatus;
    render(<McpSettings />);
    expect(await screen.findByRole("switch", { name: "Enable Executor MCP Gateway" })).toBeTruthy();
    expect(screen.queryByRole("table", { name: "Installed MCP servers" })).toBeNull();
    expect(calls.some(([cmd]) => cmd === "mcp_servers")).toBe(false);
  });
});
