import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PortForwardingSettings as PortForwardingConfig } from "@/lib/api";
import { TooltipProvider } from "@/components/ui/tooltip";
import { validateFixedMappingDraft, validatePortRange } from "./PortForwardingSettings";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  openSettingRow: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => {} }));
vi.mock("@/lib/settingsLinks", () => ({ openSettingRow: mocks.openSettingRow }));

const { PortForwardingSettings } = await import("./PortForwardingSettings");
const { CloudPortsView, resetPortsMemory } = await import("@/components/cloud/CloudPorts");

let config: PortForwardingConfig;
let busyPorts: Set<number>;

beforeEach(() => {
  config = {
    strategy: "same",
    rangeFrom: 20000,
    rangeTo: 29999,
    oneWorkspaceAtATime: true,
    fixedMappings: [{ remotePort: 3000, localPort: 3000, note: "Next.js app" }],
  };
  busyPorts = new Set<number>([15433]);
  mocks.openSettingRow.mockClear();
  resetPortsMemory();
  mocks.invoke.mockReset().mockImplementation(async (command: string, args?: Record<string, unknown>) => {
    switch (command) {
      case "port_forwarding_settings_get":
        return config;
      case "port_forwarding_settings_set":
        config = args?.settings as PortForwardingConfig;
        return config;
      case "port_forwarding_check_local_port":
        return busyPorts.has(Number(args?.port));
      default:
        return undefined;
    }
  });
});

afterEach(cleanup);

describe("PRO-189: Port forwarding settings validation and confirmation", () => {
  it("validates local port ranges and fixed mapping drafts (bounds, duplicates, in-use)", () => {
    expect(validatePortRange("20000", "29999")).toBeNull();
    expect(validatePortRange("0", "29999")).toBe("Enter a port from 1 to 65535.");
    expect(validatePortRange("20000", "70000")).toBe("Enter a port from 1 to 65535.");
    expect(validatePortRange("30000", "20000")).toMatch(/less than or equal/);

    const existing = [{ remotePort: 3000, localPort: 3000, note: "web" }];
    expect(validateFixedMappingDraft("0", "15432", existing)).toEqual({ remote: "Enter a port from 1 to 65535." });
    expect(validateFixedMappingDraft("5432", "65536", existing)).toEqual({ local: "Enter a port from 1 to 65535." });
    expect(validateFixedMappingDraft("3000", "15432", existing)).toEqual({ remote: "Remote port 3000 is already mapped." });
    expect(validateFixedMappingDraft("5432", "3000", existing)).toEqual({ local: "Local port 3000 is already mapped." });
    expect(validateFixedMappingDraft("5432", "15432", existing, true).local).toMatch(/already in use/);
    expect(validateFixedMappingDraft("5432", "15432", existing, false)).toEqual({});
  });

  it("updates strategy, range, one-workspace toggle, and validates/adds/removes fixed mappings", async () => {
    render(<PortForwardingSettings />);
    await screen.findByTestId("fixed-mapping-3000");

    // Switch strategy to "Port from a range".
    fireEvent.click(screen.getByRole("radio", { name: "Port from a range" }));
    await waitFor(() =>
      expect(mocks.invoke).toHaveBeenCalledWith("port_forwarding_settings_set", {
        settings: expect.objectContaining({ strategy: "range" }),
      }),
    );

    // Reject a local port that is currently in use.
    fireEvent.change(screen.getByLabelText("Remote port"), { target: { value: "5432" } });
    fireEvent.change(screen.getByLabelText("Local port"), { target: { value: "15433" } });
    fireEvent.click(screen.getByRole("button", { name: /Add mapping/ }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/Port 15433 is already in use/);

    // Add a free fixed mapping with a note.
    fireEvent.change(screen.getByLabelText("Local port"), { target: { value: "15432" } });
    fireEvent.change(screen.getByLabelText("Mapping note"), { target: { value: "Postgres" } });
    fireEvent.click(screen.getByRole("button", { name: /Add mapping/ }));
    expect(await screen.findByTestId("fixed-mapping-5432")).toBeTruthy();
    expect(within(screen.getByTestId("fixed-mapping-5432")).getByText("Postgres")).toBeTruthy();

    // Remove the mapping.
    fireEvent.click(screen.getByRole("button", { name: "Remove mapping for remote port 5432" }));
    await waitFor(() => expect(screen.queryByTestId("fixed-mapping-5432")).toBeNull());
  });

  it("confirms stopping another workspace when one workspace at a time is active and links to Settings on range exhaustion", async () => {
    let otherWorkspaceActive = true;
    let rangeExhausted = false;
    mocks.invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === "cloud_port_forwards") return [];
      if (command === "cloud_port_settings") return { enabled: true, auto: false };
      if (command === "cloud_port_forward") {
        if (rangeExhausted) throw "cloud_port_range_exhausted:20000:20005";
        if (otherWorkspaceActive && !args?.replaceOtherWorkspaces) {
          throw "cloud_port_other_workspace_active:cloud-1:api-staging";
        }
        otherWorkspaceActive = false;
        return { port: Number(args?.port), localPort: 3000, reassigned: false, state: "open", auto: false };
      }
      return undefined;
    });

    const client = {
      listPorts: vi.fn(async () => ({ detected: true, ports: [{ port: 3000 }] })),
    } as never;

    render(
      <TooltipProvider>
        <CloudPortsView
          workspaceKey="cloud:org:ws-2"
          connectionId="cloud-2"
          client={client}
          state={{ state: "connected", capabilities: ["ports/1"], runtimeGeneration: 1, runtimeVersion: "1.0.0", authority: "manage" }}
          mayOpen
          active
        />
      </TooltipProvider>,
    );

    const row = await screen.findByTestId("cloud-port");
    fireEvent.click(within(row).getByRole("button", { name: "Forward" }));

    expect(await screen.findByText("Stop forwarding for api-staging?")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Stop and forward" }));

    await waitFor(() =>
      expect(mocks.invoke).toHaveBeenCalledWith("cloud_port_forward", {
        connectionId: "cloud-2",
        port: 3000,
        localPort: null,
        exact: false,
        replaceOtherWorkspaces: true,
      }),
    );
    expect(await screen.findByTestId("cloud-port-address")).toBeTruthy();

    // Now test range-exhausted error linking directly to Settings › Connections.
    rangeExhausted = true;
    const input = screen.getByLabelText("Workspace port");
    fireEvent.change(input, { target: { value: "4000" } });
    fireEvent.submit(input.closest("form")!);

    const exhausted = await screen.findByTestId("cloud-port-range-exhausted");
    expect(exhausted.textContent).toContain("No free local port in 20000–20005");
    fireEvent.click(within(exhausted).getByRole("button", { name: "Settings › Connections" }));
    expect(mocks.openSettingRow).toHaveBeenCalledWith("integrations.portForwardingRange");
  });
});
