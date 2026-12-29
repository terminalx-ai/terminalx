import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn(async () => () => {}),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke, Channel: class {} }));
vi.mock("@tauri-apps/api/event", () => ({ listen: mocks.listen }));

beforeEach(() => {
  mocks.invoke.mockReset().mockRejectedValue(new Error("mocked backend"));
  mocks.listen.mockReset().mockResolvedValue(async () => {});
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("PRO-151 Keep Mac awake & Full Disk Access", () => {
  it("toggles Keep this Mac awake while agents work on macOS and persists via Rust", async () => {
    vi.resetModules();
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    mocks.invoke.mockImplementation(async (cmd: string, args?: { enabled?: boolean }) => {
      if (cmd === "keep_awake_status") {
        return { supported: true, agentsEnabled: true, holding: false, reasons: [], onAcPower: true, batteryPercent: 90 };
      }
      if (cmd === "set_keep_awake_agents") {
        return { supported: true, agentsEnabled: args?.enabled ?? false, holding: false, reasons: [], onAcPower: true, batteryPercent: 90 };
      }
      if (cmd === "full_disk_access_status") {
        return { supported: true, status: "not-granted" };
      }
      return undefined;
    });

    const { KeepAwakeAgentsRow } = await import("./SystemPowerSettings");
    render(<KeepAwakeAgentsRow />);

    const toggle = await screen.findByRole("switch", { name: "Keep this Mac awake while agents work" });
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("keep_awake_status"));
    expect(toggle.getAttribute("aria-checked")).toBe("true");

    await act(async () => {
      fireEvent.click(toggle);
    });
    expect(mocks.invoke).toHaveBeenCalledWith("set_keep_awake_agents", { enabled: false });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
  });

  it("says it is not allowed yet, opens System Settings, shows error on open failure, and flips to Allowed on focus return", async () => {
    vi.resetModules();
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    let fdaStatus: "not-granted" | "granted" = "not-granted";
    let failOpen = true;
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "keep_awake_status") {
        return { supported: true, agentsEnabled: true, holding: false, reasons: [], onAcPower: true, batteryPercent: 100 };
      }
      if (cmd === "full_disk_access_status") {
        return { supported: true, status: fdaStatus };
      }
      if (cmd === "open_full_disk_access_settings") {
        if (failOpen) throw new Error("open failed");
        return undefined;
      }
      return undefined;
    });

    const { FullDiskAccessRow, FDA_OPEN_ERROR } = await import("./SystemPowerSettings");
    render(<FullDiskAccessRow />);

    await waitFor(() => expect(screen.getByTestId("fda-not-granted").textContent).toBe("Not allowed yet"));

    // Failed System Settings launch displays the screen 09.04 fallback guidance.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Open System Settings" }));
    });
    expect(screen.getByTestId("fda-error").textContent).toBe(FDA_OPEN_ERROR);

    // Succeeding launch clears the error.
    failOpen = false;
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Open System Settings" }));
    });
    expect(screen.queryByTestId("fda-error")).toBeNull();

    // Returning to the app after granting Full Disk Access flips the row to Allowed.
    fdaStatus = "granted";
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => expect(screen.getByTestId("fda-granted").textContent).toContain("Allowed"));
  });

  it("hides both macOS-only rows on non-macOS platforms", async () => {
    vi.resetModules();
    vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    const { FullDiskAccessRow, KeepAwakeAgentsRow } = await import("./SystemPowerSettings");
    const { container } = render(<><KeepAwakeAgentsRow /><FullDiskAccessRow /></>);
    expect(container.firstChild).toBeNull();
  });

  it("shows the Keeping awake hint in StatusBar while an assertion is held", async () => {
    vi.resetModules();
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    const keepAwake = await import("@/lib/keepAwake");
    const { StatusBar } = await import("@/components/layout/StatusBar");
    const { TooltipProvider } = await import("@/components/ui/tooltip");

    keepAwake.applyKeepAwakeStatus({
      supported: true,
      agentsEnabled: true,
      holding: true,
      reasons: ["Agents are working in TerminalX"],
      onAcPower: true,
      batteryPercent: 80,
    });

    render(
      <TooltipProvider>
        <StatusBar />
      </TooltipProvider>,
    );

    expect(screen.getByTestId("status-keeping-awake").textContent).toContain("Keeping awake");

    act(() => {
      keepAwake.applyKeepAwakeStatus({
        supported: true,
        agentsEnabled: true,
        holding: false,
        reasons: [],
        onAcPower: true,
        batteryPercent: 80,
      });
    });
    expect(screen.queryByTestId("status-keeping-awake")).toBeNull();
    vi.unstubAllGlobals();
  });
});
