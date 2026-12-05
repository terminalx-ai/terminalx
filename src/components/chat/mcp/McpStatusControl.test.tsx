import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { McpStatusControl, summaryLine } from "./McpStatusControl";
import type { McpStatusSnapshot } from "@/lib/api";
import { copyText } from "@/lib/clipboard";

vi.mock("@/lib/clipboard", () => ({ copyText: vi.fn().mockResolvedValue(undefined) }));
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const SAMPLE_SNAPSHOT: McpStatusSnapshot = {
  harness: "claude",
  cwd: "/repo/demo",
  checkedAt: "2026-11-28T14:31:00Z",
  source: "claude mcp list",
  servers: [
    { name: "github", state: "connected", toolCount: 12, transport: "HTTP", target: "https://api.githubcopilot.com/mcp/" },
    { name: "linear", state: "needs_auth", transport: "SSE", target: "https://mcp.linear.app/sse" },
    { name: "postgres", state: "error", error: "Failed to connect: ECONNREFUSED 127.0.0.1:5432", transport: "stdio", target: "npx pg-mcp" },
    { name: "sentry", state: "pending", transport: "HTTP" },
    { name: "slack", state: "disabled", transport: "stdio" },
  ],
};

function renderControl(props: Partial<Parameters<typeof McpStatusControl>[0]> = {}) {
  const fetchStatus = props.fetchStatus ?? vi.fn().mockResolvedValue(SAMPLE_SNAPSHOT);
  const onSignIn = props.onSignIn ?? vi.fn();
  const view = render(
    <TooltipProvider>
      <McpStatusControl cwd="/repo/demo" harness="claude" onSignIn={onSignIn} fetchStatus={fetchStatus} {...props} />
    </TooltipProvider>,
  );
  return { ...view, fetchStatus, onSignIn };
}

it("formats summary counts matching all five server states (PRO-224)", () => {
  expect(summaryLine(SAMPLE_SNAPSHOT.servers)).toBe("1 connected · 1 error · 1 needs auth · 1 pending · 1 off");
  expect(summaryLine([])).toBe("No MCP servers configured");
});

it("shows server count and error dot on the composer button, lists all server states, refreshes, and signs in (PRO-224)", async () => {
  const { fetchStatus, onSignIn } = renderControl();

  await waitFor(() => expect(screen.getByTestId("mcp-server-count").textContent).toBe("5"));
  expect(screen.getByTestId("mcp-status-dot").getAttribute("data-tone")).toBe("error");

  // Open popover
  fireEvent.click(screen.getByTestId("mcp-status-button"));
  expect(screen.getByTestId("mcp-summary").textContent).toBe("1 connected · 1 error · 1 needs auth · 1 pending · 1 off");
  expect(screen.getByTestId("mcp-server-row-github").textContent).toContain("12 tools");
  expect(screen.getByTestId("mcp-server-row-github").textContent).toContain("Connected");
  expect(screen.getByTestId("mcp-server-row-postgres").textContent).toContain("Error");
  expect(screen.getByTestId("mcp-server-row-postgres").textContent).toContain("ECONNREFUSED");
  expect(screen.getByTestId("mcp-server-row-linear").textContent).toContain("Needs auth");
  expect(screen.getByTestId("mcp-server-row-sentry").textContent).toContain("Pending");
  expect(screen.getByTestId("mcp-server-row-slack").textContent).toContain("Disabled");
  expect(screen.getByTestId("mcp-checked-at").textContent).toContain("Checked at 14:31 · the running agent can differ");

  // Refresh re-runs probe with refresh = true
  fireEvent.click(screen.getByTestId("mcp-refresh"));
  await waitFor(() => expect(fetchStatus).toHaveBeenCalledWith("/repo/demo", "claude", true));

  // Sign in opens /mcp in terminal view
  fireEvent.click(screen.getByTestId("mcp-signin-linear"));
  expect(onSignIn).toHaveBeenCalledTimes(1);
});

it("opens Details dialog with error text, Copy error, Sign in again in terminal view, and Refresh (PRO-224)", async () => {
  const { fetchStatus, onSignIn } = renderControl();
  await waitFor(() => expect(screen.getByTestId("mcp-server-count").textContent).toBe("5"));

  fireEvent.click(screen.getByTestId("mcp-status-button"));
  fireEvent.click(screen.getByTestId("mcp-details-button"));

  expect(screen.getByTestId("mcp-details-dialog")).toBeTruthy();
  expect(screen.getByTestId("mcp-details-checked").textContent).toContain("Checked at 14:31 · from claude mcp list in this worktree");
  expect(screen.getByTestId("mcp-error-text-postgres").textContent).toContain("ECONNREFUSED 127.0.0.1:5432");

  // Copy error copies the broken server's error message
  fireEvent.click(screen.getByTestId("mcp-copy-error-postgres"));
  await waitFor(() => expect(copyText).toHaveBeenCalledWith("Failed to connect: ECONNREFUSED 127.0.0.1:5432"));

  // Refresh inside details dialog re-runs probe
  fireEvent.click(screen.getByTestId("mcp-details-refresh"));
  await waitFor(() => expect(fetchStatus).toHaveBeenCalledWith("/repo/demo", "claude", true));

  // Errored server offers 'Sign in again in terminal view'
  const signInAgain = screen.getByTestId("mcp-details-signin-postgres");
  expect(signInAgain.textContent).toContain("Sign in again in terminal view");
  fireEvent.click(signInAgain);
  expect(onSignIn).toHaveBeenCalledTimes(1);
});

it("shows terminalx built-in server with its tools and icon/letter badges for common MCP servers (PRO-229)", async () => {
  const snapshot: McpStatusSnapshot = {
    harness: "claude",
    cwd: "/repo/demo",
    checkedAt: "2026-11-28T14:31:00Z",
    source: "claude mcp list",
    servers: [
      { name: "terminalx", state: "connected", toolCount: 11, transport: "stdio", target: "raccoon mcp", builtIn: true },
      { name: "github", state: "connected", toolCount: 12, transport: "HTTP" },
      { name: "notion", state: "connected", toolCount: 4, transport: "HTTP" },
      { name: "playwright", state: "connected", toolCount: 8, transport: "stdio" },
      { name: "figma", state: "connected", toolCount: 5, transport: "HTTP" },
      { name: "acme-internal", state: "connected", toolCount: 2, transport: "stdio" },
    ],
  };
  renderControl({ fetchStatus: vi.fn().mockResolvedValue(snapshot) });
  await waitFor(() => expect(screen.getByTestId("mcp-server-count").textContent).toBe("6"));

  fireEvent.click(screen.getByTestId("mcp-status-button"));
  const txRow = screen.getByTestId("mcp-server-row-terminalx");
  expect(txRow.textContent).toContain("terminalx");
  expect(txRow.textContent).toContain("built in");
  expect(txRow.textContent).toContain("11 tools");
  expect(screen.getByTestId("mcp-builtin-terminalx").textContent).toBe("built in");
  expect(screen.getByTestId("mcp-server-badge-terminalx").textContent).toBe("TX");
  expect(screen.getByTestId("mcp-server-badge-github").textContent).toBe("GH");
  expect(screen.getByTestId("mcp-server-badge-notion").textContent).toBe("NT");
  expect(screen.getByTestId("mcp-server-badge-playwright").textContent).toBe("PW");
  expect(screen.getByTestId("mcp-server-badge-figma").textContent).toBe("FG");
  expect(screen.getByTestId("mcp-server-badge-acme-internal").textContent).toBe("AI");
});

it("asks again when MCP servers change in Settings, instead of keeping the cached list for the folder and agent", async () => {
  const { invalidateMcpStatus } = await import("@/lib/startupCache");
  const fetchStatus = vi.fn().mockResolvedValueOnce(SAMPLE_SNAPSHOT).mockResolvedValue({ ...SAMPLE_SNAPSHOT, servers: SAMPLE_SNAPSHOT.servers.slice(0, 1) });
  renderControl({ fetchStatus });
  await waitFor(() => expect(screen.getByTestId("mcp-server-count").textContent).toBe("5"));
  expect(fetchStatus).toHaveBeenCalledTimes(1);

  invalidateMcpStatus();

  await waitFor(() => expect(screen.getByTestId("mcp-server-count").textContent).toBe("1"));
  expect(fetchStatus).toHaveBeenLastCalledWith("/repo/demo", "claude", true);
});
