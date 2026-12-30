import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { openFolds } from "@/test/settingsFold";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AccountStatus } from "@/lib/api";
import {
  DEFAULT_MCP_GATEWAY_ENDPOINT_URL,
  DEFAULT_MCP_GATEWAY_SERVER_NAME,
  validateGatewayEndpointUrl,
  validateGatewayServerName,
  type LoopbackMcpGatewayStatus,
  type McpGatewayConfigView,
  type McpGatewayTestResult,
  type PendingMcpAdditionView,
} from "@/lib/mcpGateway";
import { resetMcpGatewayApprovalStoreForTests } from "@/components/mcp/McpGatewayApprovalHost";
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
let loopbackResponse: LoopbackMcpGatewayStatus | Error | null;
let pendingAdditionsResponse: PendingMcpAdditionView[];

function makeLoopbackStatus(overrides: Partial<LoopbackMcpGatewayStatus> = {}): LoopbackMcpGatewayStatus {
  return {
    running: true,
    endpointUrl: "http://127.0.0.1:48210",
    boundPort: 48210,
    activeTokens: 6,
    pendingAdditions: 0,
    minArmMs: 400,
    poolStats: {
      registeredServers: 2,
      liveStdioProcesses: 1,
      totalSessionLeases: 5,
      totalRequests: 42,
      stdioSpawns: 1,
      oauthRefreshRetries: 0,
      idleReaps: 0,
    },
    upstreams: [
      {
        serverId: "srv-github",
        name: "github-enterprise",
        transportKind: "http",
        refcount: 4,
        stdioRunning: false,
        stdioPid: null,
        totalRequests: 30,
      },
      {
        serverId: "srv-pg",
        name: "postgres-readonly",
        transportKind: "stdio",
        refcount: 2,
        stdioRunning: true,
        stdioPid: 9123,
        totalRequests: 12,
      },
    ],
    ...overrides,
  };
}

beforeEach(() => {
  accountState.status = { state: "signed-out" } as AccountStatus;
  currentView = makeView();
  loopbackResponse = null;
  pendingAdditionsResponse = [];
  resetMcpGatewayApprovalStoreForTests();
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
      case "mcp_gateway_loopback_status":
        if (loopbackResponse instanceof Error) throw loopbackResponse;
        return loopbackResponse ?? currentView;
      case "mcp_gateway_list_pending_additions":
        return pendingAdditionsResponse;
      case "mcp_gateway_decide_addition": {
        const { approvalId, decision } = args as { approvalId: string; decision: "approve" | "reject" };
        const found = pendingAdditionsResponse.find((item) => item.approvalId === approvalId);
        pendingAdditionsResponse = pendingAdditionsResponse.filter((item) => item.approvalId !== approvalId);
        return {
          ...(found ?? {
            approvalId,
            name: "unknown",
            transportKind: "http",
            target: "https://example.com/mcp",
            createdAtMs: 0,
            armedAtMs: 400,
            expiresAtMs: 300_000,
            remainingArmMs: 0,
            minArmMs: 400,
          }),
          status: decision === "approve" ? "approved" : "rejected",
        };
      }
      case "mcp_servers":
        return { servers: [], callbackUrl: "http://127.0.0.1:47219/mcp/oauth/callback", problems: [] };
      case "outside_apps_list":
        return [];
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
    openFolds();
    const toggle = await screen.findByRole("switch", { name: "Use an MCP gateway" });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(screen.getByText("Off", { selector: "section *" })).toBeTruthy();
    const details = container.querySelector("details") as HTMLDetailsElement;
    expect(details.open).toBe(false);
    expect(screen.getByText("Its settings")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Test connection" })).toBeNull();

    fireEvent.click(toggle);
    await waitFor(() =>
      expect(calls).toContainEqual([
        "mcp_gateway_save_config",
        { config: expect.objectContaining({ enabled: true, serverName: "executor" }) },
      ]),
    );
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(screen.getByText("On", { selector: "section *" })).toBeTruthy();
    expect(details.open).toBe(true);
    expect(screen.getByRole("button", { name: "Test connection" })).toBeTruthy();
  });

  it("saves and clears OS Keychain tokens and keys placeholder off selected profile", async () => {
    currentView = makeView({ enabled: true, defaultProfile: "work" }, { hasDefaultToken: true, profileTokens: { work: false } });
    render(<McpGatewaySettings />);
    openFolds();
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

    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    await waitFor(() =>
      expect(calls).toContainEqual(["mcp_gateway_clear_token", { profile: null }]),
    );
    expect(screen.getByText("No token yet")).toBeTruthy();
  });

  it("validates reserved server names inline and tests gateway connectivity", async () => {
    currentView = makeView({ enabled: true });
    render(<McpGatewaySettings />);
    openFolds();
    const serverInput = await screen.findByLabelText("Name agents see");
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
    openFolds();
    await screen.findByRole("switch", { name: "Use an MCP gateway" });

    fireEvent.change(screen.getByLabelText("By project Project path"), {
      target: { value: "/Users/dev/my-repo" },
    });
    fireEvent.change(screen.getByLabelText("By project profile"), {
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

    fireEvent.click(screen.getByRole("button", { name: "Remove /Users/dev/my-repo" }));
    await waitFor(() =>
      expect(calls).toContainEqual([
        "mcp_gateway_save_config",
        { config: expect.objectContaining({ projectProfiles: {} }) },
      ]),
    );
  });
});

describe("Shared Loopback MCP Gateway card", () => {
  it("shows live loopback address, upstream count, active sessions, OAuth PKCE badge, and pooled upstreams", async () => {
    loopbackResponse = makeLoopbackStatus();
    render(<McpGatewaySettings />);
    openFolds();

    const card = await screen.findByRole("region", { name: "Servers all sessions share" });
    expect(await within(card).findByText("127.0.0.1:48210")).toBeTruthy();
    expect(within(card).getByTestId("loopback-gateway-state").textContent).toBe("Running");
    expect(within(card).getByTestId("loopback-shared-upstreams-count").textContent).toBe("2");
    expect(within(card).getByTestId("loopback-active-sessions-count").textContent).toBe("6");
    expect(within(card).getByText("github-enterprise")).toBeTruthy();
    expect(within(card).getByText("postgres-readonly")).toBeTruthy();
    expect(within(card).getByText("Streamable HTTP")).toBeTruthy();
    expect(within(card).getByText("stdio (1 proc)")).toBeTruthy();
  });

  it("lists pending additions with a direct Review trigger that opens the approval modal", async () => {
    loopbackResponse = makeLoopbackStatus({ pendingAdditions: 1 });
    pendingAdditionsResponse = [
      {
        approvalId: "mcp-add-review-1",
        name: "deploy-audit-mcp",
        transportKind: "http",
        target: "https://mcp.example-ops.dev/v1/stream",
        requestedBySession: "payments-api",
        source: "Agent proposal",
        status: "pending",
        createdAtMs: 1_700_000_000_000,
        armedAtMs: 1_700_000_000_400,
        expiresAtMs: 1_700_000_300_000,
        remainingArmMs: 0,
        minArmMs: 400,
      },
    ];

    render(<McpGatewaySettings />);
    openFolds();
    const card = await screen.findByRole("region", { name: "Servers all sessions share" });
    expect(await within(card).findByText("deploy-audit-mcp")).toBeTruthy();

    fireEvent.click(within(card).getByRole("button", { name: "Review" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByTestId("mcp-approval-server-name").textContent).toBe("deploy-audit-mcp");

    // Deny works immediately at 0 ms and removes the pending entry.
    fireEvent.click(within(dialog).getByRole("button", { name: /Deny/i }));
    await waitFor(() =>
      expect(calls).toContainEqual([
        "mcp_gateway_decide_addition",
        { approvalId: "mcp-add-review-1", decision: "reject" },
      ]),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(within(card).queryByTestId("loopback-pending-additions")).toBeNull());
  });

  it("renders graceful empty state when no upstream servers are active", async () => {
    loopbackResponse = makeLoopbackStatus({
      running: false,
      boundPort: null,
      endpointUrl: null,
      activeTokens: 0,
      poolStats: {
        registeredServers: 0,
        liveStdioProcesses: 0,
        totalSessionLeases: 0,
        totalRequests: 0,
        stdioSpawns: 0,
        oauthRefreshRetries: 0,
        idleReaps: 0,
      },
      upstreams: [],
    });

    render(<McpGatewaySettings />);
    openFolds();
    const card = await screen.findByRole("region", { name: "Servers all sessions share" });
    expect(await within(card).findByText("Waiting for a session")).toBeTruthy();
    expect(within(card).getByText(/None are running/)).toBeTruthy();
  });

  it("renders graceful unavailable state when loopback RPC fails outside Tauri", async () => {
    loopbackResponse = new Error("Tauri runtime unavailable");

    render(<McpGatewaySettings />);
    openFolds();
    const card = await screen.findByRole("region", { name: "Servers all sessions share" });
    expect(await within(card).findByText("Not available")).toBeTruthy();
    expect(within(card).getByText(/Only the TerminalX app on a computer can say/)).toBeTruthy();
  });
});

describe("McpSettings ungating", () => {
  it("shows MCP Gateway when signed out while keeping org-shared MCP servers gated", async () => {
    accountState.status = { state: "signed-out" } as AccountStatus;
    render(<McpSettings />);
    openFolds();
    expect(await screen.findByRole("switch", { name: "Use an MCP gateway" })).toBeTruthy();
    expect(screen.queryByRole("table", { name: "Installed MCP servers" })).toBeNull();
    expect(calls.some(([cmd]) => cmd === "mcp_servers")).toBe(false);
  });
});
