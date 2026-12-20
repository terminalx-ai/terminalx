import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PendingMcpAdditionView } from "@/lib/mcpGateway";
import { McpGatewayApprovalModal } from "./McpGatewayApprovalModal";
import {
  McpGatewayApprovalHost,
  openMcpGatewayApproval,
  resetMcpGatewayApprovalStoreForTests,
} from "./McpGatewayApprovalHost";

const { invoke, listen } = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen }));

function makeProposal(overrides: Partial<PendingMcpAdditionView> = {}): PendingMcpAdditionView {
  return {
    approvalId: "mcp-add-123",
    name: "deploy-audit-mcp",
    transportKind: "http",
    target: "https://mcp.example-ops.dev/v1/stream",
    requestedBySession: "payments-api / feat/webhook-retries",
    source: "Builder Agent · Turn 14",
    requestedScopes: ["deploys:read", "incidents:read", "audit_logs:query"],
    status: "pending",
    createdAtMs: 1_700_000_000_000,
    armedAtMs: 1_700_000_000_400,
    expiresAtMs: 1_700_000_300_000,
    remainingArmMs: 400,
    minArmMs: 400,
    ...overrides,
  };
}

beforeEach(() => {
  invoke.mockReset();
  listen.mockReset();
  listen.mockResolvedValue(() => {});
  resetMcpGatewayApprovalStoreForTests();
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  resetMcpGatewayApprovalStoreForTests();
  vi.clearAllMocks();
});

describe("McpGatewayApprovalModal", () => {
  it("renders all security-critical proposal details and anti-clickjacking notice", () => {
    const proposal = makeProposal();
    render(
      <McpGatewayApprovalModal
        open
        proposal={proposal}
        gatewayHostLabel="127.0.0.1:48210"
      />,
    );

    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(screen.getByTestId("mcp-approval-server-name").textContent).toBe("deploy-audit-mcp");
    expect(screen.getByTestId("mcp-approval-transport").textContent).toContain("Streamable HTTP");
    expect(screen.getByTestId("mcp-approval-target").textContent).toBe(
      "https://mcp.example-ops.dev/v1/stream",
    );
    expect(screen.getByTestId("mcp-approval-scopes").textContent).toContain("deploys:read");
    expect(screen.getByTestId("mcp-approval-scopes").textContent).toContain("incidents:read");
    expect(screen.getByTestId("mcp-approval-scopes").textContent).toContain("audit_logs:query");
    expect(screen.getByTestId("mcp-approval-session").textContent).toBe(
      "payments-api / feat/webhook-retries",
    );
    expect(screen.getByTestId("mcp-approval-return-notice").textContent).toContain(
      "Return disabled to prevent accidental approval",
    );
    expect(screen.getByText(/Gateway · 127\.0\.0\.1:48210/)).toBeTruthy();
  });

  it("renders stdio transport details cleanly when a local command server is proposed", () => {
    const proposal = makeProposal({
      name: "postgres-readonly",
      transportKind: "stdio",
      target: "npx -y @example/mcp-postgres --readonly",
      requestedScopes: null,
    });
    render(<McpGatewayApprovalModal open proposal={proposal} />);

    expect(screen.getByTestId("mcp-approval-transport").textContent).toContain("stdio");
    expect(screen.getByText("Target Command")).toBeTruthy();
    expect(screen.getByTestId("mcp-approval-target").textContent).toBe(
      "npx -y @example/mcp-postgres --readonly",
    );
    expect(screen.getByTestId("mcp-approval-scopes").textContent).toContain("no OAuth PKCE scopes");
  });

  it("keeps Approve & Add Server disabled during the 400 ms arming window and enables cleanly after 400 ms", async () => {
    vi.useFakeTimers();
    const proposal = makeProposal({ remainingArmMs: 0, minArmMs: 400 });
    const onResolved = vi.fn();
    invoke.mockResolvedValueOnce({ ...proposal, status: "approved" });

    render(<McpGatewayApprovalModal open proposal={proposal} onResolved={onResolved} />);

    const approveBtn = screen.getByTestId("mcp-approval-confirm-button") as HTMLButtonElement;
    expect(approveBtn.disabled).toBe(true);
    expect(approveBtn.getAttribute("data-armed")).toBe("false");
    expect(screen.getByTestId("mcp-approval-arming-ring")).toBeTruthy();

    // Attempting to click during the arming window must not fire the RPC.
    fireEvent.click(approveBtn);
    expect(invoke).not.toHaveBeenCalled();

    // Still disabled at 399 ms.
    await act(async () => {
      vi.advanceTimersByTime(399);
    });
    expect(approveBtn.disabled).toBe(true);
    expect(approveBtn.getAttribute("data-armed")).toBe("false");
    fireEvent.click(approveBtn);
    expect(invoke).not.toHaveBeenCalled();

    // Cleanly armed at 400 ms.
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(approveBtn.disabled).toBe(false);
    expect(approveBtn.getAttribute("data-armed")).toBe("true");
    expect(screen.queryByTestId("mcp-approval-arming-ring")).toBeNull();

    // Clicking Approve & Add Server after 400 ms calls decide with "approve".
    await act(async () => {
      fireEvent.click(approveBtn);
    });
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith("mcp_gateway_decide_addition", {
      approvalId: "mcp-add-123",
      decision: "approve",
    });
    expect(onResolved).toHaveBeenCalledWith(
      expect.objectContaining({ approvalId: "mcp-add-123", status: "approved" }),
      "approve",
    );
  });

  it("never triggers approval on Enter or Cmd+Enter, even after the 400 ms arming delay", async () => {
    vi.useFakeTimers();
    const proposal = makeProposal();
    const onDecide = vi.fn(async () => ({ ...proposal, status: "approved" as const }));

    render(<McpGatewayApprovalModal open proposal={proposal} onDecide={onDecide} />);

    const dialog = screen.getByRole("dialog");
    const approveBtn = screen.getByTestId("mcp-approval-confirm-button") as HTMLButtonElement;

    // Enter while arming.
    fireEvent.keyDown(window, { key: "Enter" });
    fireEvent.keyDown(dialog, { key: "Enter" });
    expect(onDecide).not.toHaveBeenCalled();

    // Wait past 400 ms so the button is armed.
    await act(async () => {
      vi.advanceTimersByTime(500);
    });
    expect(approveBtn.disabled).toBe(false);

    // Focus the armed button and press Enter / Cmd+Enter / Ctrl+Enter.
    approveBtn.focus();
    fireEvent.keyDown(approveBtn, { key: "Enter" });
    fireEvent.keyDown(dialog, { key: "Enter" });
    fireEvent.keyDown(window, { key: "Enter" });
    fireEvent.keyDown(window, { key: "Enter", metaKey: true });
    fireEvent.keyDown(window, { key: "Enter", ctrlKey: true });
    expect(onDecide).not.toHaveBeenCalled();
  });

  it("allows Deny button to reject immediately at 0 ms with zero delay", async () => {
    vi.useFakeTimers();
    const proposal = makeProposal();
    const onResolved = vi.fn();
    invoke.mockResolvedValueOnce({ ...proposal, status: "rejected" });

    render(<McpGatewayApprovalModal open proposal={proposal} onResolved={onResolved} />);

    const approveBtn = screen.getByTestId("mcp-approval-confirm-button") as HTMLButtonElement;
    const denyBtn = screen.getByRole("button", { name: /Deny/i }) as HTMLButtonElement;
    expect(approveBtn.disabled).toBe(true);
    expect(denyBtn.disabled).toBe(false);

    await act(async () => {
      fireEvent.click(denyBtn);
    });

    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith("mcp_gateway_decide_addition", {
      approvalId: "mcp-add-123",
      decision: "reject",
    });
    expect(onResolved).toHaveBeenCalledWith(
      expect.objectContaining({ approvalId: "mcp-add-123", status: "rejected" }),
      "reject",
    );
  });

  it("allows Escape to reject immediately at 0 ms without duplicate RPC calls", async () => {
    vi.useFakeTimers();
    const proposal = makeProposal();
    const onResolved = vi.fn();
    invoke.mockResolvedValueOnce({ ...proposal, status: "rejected" });

    render(<McpGatewayApprovalModal open proposal={proposal} onResolved={onResolved} />);

    const dialog = screen.getByRole("dialog");
    await act(async () => {
      fireEvent.keyDown(dialog, { key: "Escape" });
    });

    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith("mcp_gateway_decide_addition", {
      approvalId: "mcp-add-123",
      decision: "reject",
    });
    expect(onResolved).toHaveBeenCalledWith(
      expect.objectContaining({ approvalId: "mcp-add-123", status: "rejected" }),
      "reject",
    );
  });

  it("surfaces backend not_armed_yet errors clearly without silently dismissing", async () => {
    vi.useFakeTimers();
    const proposal = makeProposal();
    const onResolved = vi.fn();
    invoke.mockRejectedValueOnce(new Error("not_armed_yet"));

    render(<McpGatewayApprovalModal open proposal={proposal} onResolved={onResolved} />);

    await act(async () => {
      vi.advanceTimersByTime(400);
    });

    const approveBtn = screen.getByTestId("mcp-approval-confirm-button") as HTMLButtonElement;
    await act(async () => {
      fireEvent.click(approveBtn);
    });

    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("not_armed_yet");
    expect(onResolved).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog")).toBeTruthy();
  });
});

describe("McpGatewayApprovalHost", () => {
  it("performs zero idle polling outside Tauri runtime and opens on demand", async () => {
    render(<McpGatewayApprovalHost />);
    expect(invoke).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();

    const proposal = makeProposal({ approvalId: "mcp-add-on-demand", name: "telemetry-mcp" });
    act(() => {
      openMcpGatewayApproval(proposal, "127.0.0.1:49100");
    });

    expect(await screen.findByRole("dialog")).toBeTruthy();
    expect(screen.getByTestId("mcp-approval-server-name").textContent).toBe("telemetry-mcp");

    invoke.mockResolvedValueOnce({ ...proposal, status: "rejected" });
    fireEvent.click(screen.getByRole("button", { name: /Deny/i }));

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(invoke).toHaveBeenCalledWith("mcp_gateway_decide_addition", {
      approvalId: "mcp-add-on-demand",
      decision: "reject",
    });
  });

  it("loads pending additions when runtime listeners are enabled and renders the modal", async () => {
    const proposal = makeProposal({ approvalId: "mcp-add-live", name: "linear-live" });
    invoke.mockResolvedValueOnce([proposal]);

    render(<McpGatewayApprovalHost enableRuntimeListeners />);

    expect(await screen.findByRole("dialog")).toBeTruthy();
    expect(screen.getByTestId("mcp-approval-server-name").textContent).toBe("linear-live");
    expect(invoke).toHaveBeenCalledWith("mcp_gateway_list_pending_additions");
    expect(listen).toHaveBeenCalledWith("mcp_gateway_pending_addition", expect.any(Function));
  });

  it("immediately dismisses and refreshes queue on proposal_expired via Escape without trapping the user", async () => {
    const proposal = makeProposal({ approvalId: "mcp-add-expired", name: "expired-srv" });
    render(<McpGatewayApprovalHost />);

    act(() => {
      openMcpGatewayApproval(proposal);
    });
    expect(await screen.findByRole("dialog")).toBeTruthy();

    invoke.mockRejectedValueOnce(new Error("proposal_expired: Pending MCP addition has expired"));
    invoke.mockResolvedValueOnce([]);

    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(invoke).toHaveBeenCalledWith("mcp_gateway_decide_addition", {
      approvalId: "mcp-add-expired",
      decision: "reject",
    });
    expect(invoke).toHaveBeenCalledWith("mcp_gateway_list_pending_additions");
  });

  it("immediately dismisses and refreshes queue on proposal_not_found and proposal_already_resolved via Deny and Approve", async () => {
    const first = makeProposal({ approvalId: "mcp-add-missing", name: "missing-srv" });
    const second = makeProposal({ approvalId: "mcp-add-resolved", name: "resolved-srv" });
    render(<McpGatewayApprovalHost />);

    act(() => {
      openMcpGatewayApproval(first);
    });
    expect(await screen.findByRole("dialog")).toBeTruthy();

    invoke.mockRejectedValueOnce(
      new Error("proposal_not_found: Pending MCP addition 'mcp-add-missing' was not found"),
    );
    invoke.mockResolvedValueOnce([second]);

    fireEvent.click(screen.getByRole("button", { name: /Deny/i }));

    await waitFor(() => {
      expect(screen.getByTestId("mcp-approval-server-name").textContent).toBe("resolved-srv");
    });

    // Wait for the 400 ms arming delay to complete, then approve an already-resolved proposal -> dismisses cleanly!
    await waitFor(() => {
      expect(screen.getByTestId("mcp-approval-confirm-button").getAttribute("data-armed")).toBe(
        "true",
      );
    });

    invoke.mockRejectedValueOnce(
      new Error("proposal_already_resolved: Pending MCP addition was already resolved (Approved)"),
    );
    invoke.mockResolvedValueOnce([]);

    fireEvent.click(screen.getByTestId("mcp-approval-confirm-button"));

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });
});
