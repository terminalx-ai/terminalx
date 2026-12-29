import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ExternalMcpStatusView } from "@/lib/externalMcp";
import { setExternalMcpStatus } from "@/lib/externalMcpStatus";
import { resetConnectDialogForTests, type LocalAppView } from "@/lib/outsideApps";
import { ConnectAppHost } from "@/components/mcp/ConnectAppDialog";
import { OutsideAppsSection } from "./OutsideAppsSection";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

const client = (clientName: string, site: string, address: string) => ({
  clientId: `id-${clientName}`, clientName, scopes: ["mcp:read", "mcp:write"], createdAt: 1, accessExpiresAt: 2, address, goesTo: { kind: "website" as const, name: site },
});
let status: ExternalMcpStatusView;
let apps: LocalAppView[];

beforeEach(() => {
  apps = [
    { app: "chatgpt", installed: true, file: "~/.codex/config.toml", connection: "connected", access: { work: true, machines: false, cloud: false } },
    { app: "claudeDesktop", installed: true, file: "~/claude.json", connection: "none" },
    { app: "cursor", installed: true, file: "~/.cursor/mcp.json", connection: "outdated", access: { work: false, machines: false, cloud: false } },
  ];
  status = {
    running: true, tunnelRunning: true, effectiveUrl: "https://new.example.com/mcp", cloudflaredAvailable: true, recentAudit: [],
    settings: { enabled: true, port: 7742, readOnly: false, allowPairedMachines: false, allowCloud: false },
    authorizedClients: [client("ChatGPT", "chatgpt.com", "https://old.example.com"), client("Claude", "claude.ai", "https://new.example.com")],
  };
  invoke.mockImplementation(async (command: string, args: Record<string, unknown>) => {
    if (command === "external_mcp_status") return status;
    if (command === "outside_apps_list") return apps;
    if (command === "outside_apps_disconnect") { apps = apps.map((app) => (app.app === args.app ? { ...app, connection: "none", access: null } : app)); return apps[0]; }
    if (command === "external_mcp_revoke_client") { status = { ...status, authorizedClients: status.authorizedClients.filter((c) => c.clientId !== args.clientId) }; return status; }
    throw new Error(`unexpected ${command}`);
  });
});
afterEach(() => { cleanup(); resetConnectDialogForTests(); setExternalMcpStatus(null); invoke.mockReset(); });

const row = (name: string) => screen.getByText(name).closest("li")!;

it("lists what is connected, where from, and what it may do", async () => {
  render(<OutsideAppsSection />);
  await screen.findByText("ChatGPT app and Codex");
  expect(row("ChatGPT app and Codex").textContent).toContain("Starts and steers work · ~/.codex/config.toml");
  expect(row("Cursor").textContent).toContain("Only looks");
  expect(row("Cursor").textContent).toContain("Starts another TerminalX");
  expect(screen.queryByText("Claude app")).toBeNull();
  expect(row("Claude").textContent).toContain("claude.ai");
  expect(row("Claude").textContent).toContain("Connected");
});

it("says when an app's address is gone and offers to connect it again", async () => {
  render(<><OutsideAppsSection /><ConnectAppHost /></>);
  await screen.findByText("Its address is gone");
  expect(within(row("ChatGPT")).getByText("Its address is gone")).toBeTruthy();
  fireEvent.click(within(row("ChatGPT")).getByRole("button", { name: "Connect again" }));
  const dialog = await screen.findByTestId("connect-app");
  await waitFor(() => expect(within(dialog).getByRole("radio", { name: "ChatGPT" }).getAttribute("aria-checked")).toBe("true"));
});

it("disconnects an app on this computer and one on the web", async () => {
  render(<OutsideAppsSection />);
  fireEvent.click(await screen.findByRole("button", { name: "Disconnect ChatGPT app and Codex" }));
  await waitFor(() => expect(screen.queryByText("ChatGPT app and Codex")).toBeNull());
  fireEvent.click(screen.getByRole("button", { name: "Disconnect Claude" }));
  await waitFor(() => expect(screen.queryByText("claude.ai", { exact: false })).toBeNull());
  expect(invoke).toHaveBeenCalledWith("outside_apps_disconnect", { app: "chatgpt" });
  expect(invoke).toHaveBeenCalledWith("external_mcp_revoke_client", { clientId: "id-Claude" });
});
