import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { openFolds } from "@/test/settingsFold";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExternalMcpClientSnippets, ExternalMcpStatusView } from "@/lib/externalMcp";
import { ExternalMcpSettings } from "./ExternalMcpSettings";

const { invoke, calls } = vi.hoisted(() => ({
  invoke: vi.fn(),
  calls: [] as [string, unknown][],
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@/lib/settingsFile", () => ({
  useSettingsFile: () => ({ revision: 0, status: null }),
}));

function makeStatus(overrides: Partial<ExternalMcpStatusView> = {}): ExternalMcpStatusView {
  return {
    running: false,
    bindUrl: null,
    effectiveUrl: null,
    oauthMetadataUrl: null,
    tunnelRunning: false,
    tunnelUrl: null,
    cloudflaredAvailable: true,
    tokenFilePath: "/tmp/tx/run/mcp-http.token",
    lastError: null,
    settings: {
      enabled: false,
      port: 7742,
      readOnly: true,
      allowPairedMachines: false,
      allowCloud: false,
      publicUrl: null,
    },
    activePin: null,
    authorizedClients: [],
    recentAudit: [],
    ...overrides,
  };
}

let currentStatus: ExternalMcpStatusView;

beforeEach(() => {
  currentStatus = makeStatus();
  Object.defineProperty(navigator, "clipboard", {
    value: { writeText: vi.fn().mockRejectedValue(new Error("WebKit gesture required")) },
    configurable: true,
  });
  invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
    calls.push([command, args]);
    switch (command) {
      case "copy_text":
        return undefined;
      case "external_mcp_status":
        return currentStatus;
      case "external_mcp_update_settings": {
        const nextSettings = (args as { settingsInput: ExternalMcpStatusView["settings"] }).settingsInput;
        currentStatus = {
          ...currentStatus,
          running: nextSettings.enabled,
          bindUrl: nextSettings.enabled ? `http://127.0.0.1:${nextSettings.port}/mcp` : null,
          effectiveUrl: nextSettings.enabled
            ? `${nextSettings.publicUrl ?? `http://127.0.0.1:${nextSettings.port}`}/mcp`
            : null,
          settings: nextSettings,
        };
        return currentStatus;
      }
      case "external_mcp_generate_consent_pin":
        currentStatus = {
          ...currentStatus,
          activePin: {
            pin: "482910",
            expiresAt: Math.floor(Date.now() / 1000) + 300,
            remainingAttempts: 5,
          },
        };
        return currentStatus;
      case "external_mcp_tunnel_start":
        currentStatus = {
          ...currentStatus,
          tunnelRunning: true,
          tunnelUrl: "https://quiet-raccoon.trycloudflare.com",
          effectiveUrl: "https://quiet-raccoon.trycloudflare.com/mcp",
        };
        return currentStatus;
      case "external_mcp_tunnel_stop":
        currentStatus = {
          ...currentStatus,
          tunnelRunning: false,
          tunnelUrl: null,
          effectiveUrl: currentStatus.bindUrl,
        };
        return currentStatus;
      case "external_mcp_revoke_client": {
        const clientId = (args as { clientId: string }).clientId;
        currentStatus = {
          ...currentStatus,
          authorizedClients: currentStatus.authorizedClients.filter((c) => c.clientId !== clientId),
        };
        return currentStatus;
      }
      case "external_mcp_revoke_all_clients":
        currentStatus = { ...currentStatus, authorizedClients: [] };
        return currentStatus;
      case "external_mcp_rotate_token":
        return currentStatus;
      case "external_mcp_client_config": {
        const includeToken = Boolean((args as { includeToken?: boolean })?.includeToken);
        const snippets: ExternalMcpClientSnippets = {
          mcpUrl: currentStatus.effectiveUrl ?? "http://127.0.0.1:7742/mcp",
          stdioJson: '{"mcpServers":{"terminalx":{"command":"terminalx","args":["mcp","--full","--read-only"]}}}',
          httpJson: '{"mcpServers":{"terminalx":{"type":"streamable-http"}}}',
          responsesApiJson: '{"tools":[{"type":"mcp","server_label":"terminalx"}]}',
          bearerToken: includeToken ? "secret-token-value-1234567890123456" : null,
        };
        return snippets;
      }
      default:
        return currentStatus;
    }
  });
});

afterEach(() => {
  cleanup();
  calls.length = 0;
  vi.clearAllMocks();
});

describe("ExternalMcpSettings", () => {
  it("starts off with safe defaults (read-only on, paired machines and cloud off)", async () => {
    render(<ExternalMcpSettings />);
    openFolds();
    await screen.findAllByRole("switch");
    expect(screen.getByText("Off")).toBeTruthy();

    const switches = screen.getAllByRole("switch");
    // Order: enabled, readOnly, allowPairedMachines, allowCloud
    expect(switches[0].getAttribute("aria-checked")).toBe("false");
    expect(switches[1].getAttribute("aria-checked")).toBe("true");
    expect(switches[2].getAttribute("aria-checked")).toBe("false");
    expect(switches[3].getAttribute("aria-checked")).toBe("false");
  });

  it("enables the server, starts the HTTPS tunnel, and generates a 6-digit Consent PIN", async () => {
    render(<ExternalMcpSettings />);
    openFolds();
    await screen.findAllByRole("switch");

    const switches = screen.getAllByRole("switch");
    fireEvent.click(switches[0]);
    await waitFor(() => expect(screen.getByText("On at 127.0.0.1:7742")).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: "Get a public address" }));
    await waitFor(() =>
      expect(screen.getByText("https://quiet-raccoon.trycloudflare.com/mcp")).toBeTruthy(),
    );

    fireEvent.click(screen.getByRole("button", { name: "Make a code" }));
    const pinEl = await screen.findByTestId("external-mcp-consent-pin");
    expect(pinEl.textContent).toBe("482 910");
  });

  it("says who can reach it with and without a public address, and that the token works as well as a code", async () => {
    const said = () => document.querySelector('[data-testid="external-mcp"]')!.textContent!;
    const local = "Only this computer can reach it, until it has a public address.";
    const open = "Anyone who has the public address can try to connect while this is on.";
    render(<ExternalMcpSettings />);
    openFolds();
    fireEvent.click((await screen.findAllByRole("switch"))[0]);
    await screen.findByText("On at 127.0.0.1:7742");
    expect(said()).toContain(local);
    expect(said()).toContain("waits until you let it in here, or needs a one-time code or the token.");

    fireEvent.click(screen.getByRole("button", { name: "Get a public address" }));
    await waitFor(() => expect(said()).toContain(open));
    expect(said()).not.toContain(local);
    expect(said()).toContain("waits until you let it in here, or needs a one-time code or the token.");
    cleanup();

    // An address of the person's own, without the tunnel.
    currentStatus = makeStatus({ running: true, effectiveUrl: "https://mcp.example.com/mcp", settings: { ...makeStatus().settings, enabled: true, publicUrl: "https://mcp.example.com" } });
    render(<ExternalMcpSettings />);
    openFolds();
    await waitFor(() => expect(said()).toContain(open));
    expect(said()).not.toContain(local);
  });

  it("shows what connected apps did, and leaves the apps themselves to the list above", async () => {
    currentStatus = makeStatus({
      running: true,
      bindUrl: "http://127.0.0.1:7742/mcp",
      effectiveUrl: "https://quiet-raccoon.trycloudflare.com/mcp",
      settings: {
        enabled: true,
        port: 7742,
        readOnly: true,
        allowPairedMachines: false,
        allowCloud: false,
        publicUrl: null,
      },
      authorizedClients: [
        {
          clientId: "client-chatgpt",
          clientName: "ChatGPT",
          scopes: ["mcp:read"],
          createdAt: 1766000000,
          lastUsedAt: 1766000100,
          accessExpiresAt: 1766003600,
        },
      ],
      recentAudit: [
        {
          timestamp: "2026-12-21T14:00:00Z",
          client: "ChatGPT",
          authKind: "oauth",
          method: "tools/call",
          target: "machines_manage",
          allowed: false,
          reason: "Blocked: allow_paired_machines is disabled.",
        },
      ],
    });

    render(<ExternalMcpSettings />);
    openFolds();
    await screen.findAllByRole("switch");
    expect(screen.queryByText("mcp:read")).toBeNull();

    // Open audit log and verify denied cross-machine attempt renders client name and valid time.
    fireEvent.click(screen.getByRole("button", { name: /^What they did/ }));
    expect(screen.getByText("machines_manage")).toBeTruthy();
    expect(screen.getByText("Denied")).toBeTruthy();
    expect(screen.queryByText("Invalid Date")).toBeNull();
  });

  it("says what the token may do when an app was let do more than it", async () => {
    const settings = { ...makeStatus().settings, enabled: true, readOnly: false, allowCloud: true };
    currentStatus = makeStatus({ running: true, settings: { ...settings, token: { work: true, machines: true, cloud: true } } });
    const { unmount } = render(<ExternalMcpSettings />);
    openFolds();
    await screen.findByRole("button", { name: "Copy token" });
    expect(screen.queryByText(/The token does not get/)).toBeNull();
    unmount();
    currentStatus = makeStatus({ running: true, settings: { ...settings, token: { work: false, machines: true, cloud: true } } });
    render(<ExternalMcpSettings />);
    openFolds();
    expect(await screen.findByText(/it only looks, also on your cloud VMs\./)).toBeTruthy();
  });

  it("only requests the static Bearer token on explicit Copy Bearer Token click and copies via native copy_text", async () => {
    render(<ExternalMcpSettings />);
    openFolds();
    await screen.findAllByRole("switch");

    expect(calls.some(([cmd]) => cmd === "external_mcp_client_config")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Copy token" }));
    await waitFor(() =>
      expect(calls).toContainEqual(["external_mcp_client_config", { includeToken: true }]),
    );
    await waitFor(() =>
      expect(calls).toContainEqual(["copy_text", { text: "secret-token-value-1234567890123456" }]),
    );
    const status = await screen.findByRole("status");
    expect(status.textContent).toContain("Copied the token.");

    // Copy URL also routes through copy_text.
    fireEvent.click(screen.getByRole("button", { name: "Copy address" }));
    await waitFor(() =>
      expect(calls).toContainEqual(["copy_text", { text: "http://127.0.0.1:7742/mcp" }]),
    );
    await waitFor(() =>
      expect(screen.getByRole("status").textContent).toContain("Copied the address."),
    );
  });

  it("clears previous notice and surfaces an alert when clipboard copy fails", async () => {
    render(<ExternalMcpSettings />);
    openFolds();
    await screen.findAllByRole("switch");

    invoke.mockImplementationOnce(async (command: string, args?: Record<string, unknown>) => {
      calls.push([command, args]);
      if (command === "copy_text") throw new Error("pbcopy failed");
      return currentStatus;
    });

    fireEvent.click(screen.getByRole("button", { name: "Copy address" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Could not copy to clipboard:");
    expect(screen.queryByRole("status")).toBeNull();
  });
});
