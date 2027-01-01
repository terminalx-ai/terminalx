import "@testing-library/dom";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ComputerPermissionStatus } from "@/lib/api";

const mocks = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));

import { ComputerUseRows } from "./ComputerUseSettings";

const helper = "/Applications/TerminalX.app/Contents/Resources/TerminalX Computer Use Helper.app";
const status = (accessibility: string, screenshots: string, reason: string | null = null): ComputerPermissionStatus => ({
  platform: "macos",
  helperAppPath: reason ? null : helper,
  helperUnavailableReason: reason,
  permissions: [
    { id: "accessibility", status: accessibility as "granted" },
    { id: "screenshots", status: screenshots as "granted" },
  ],
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  mocks.invoke.mockReset();
});

describe("ComputerUseRows", () => {
  it("shows one Grant button per missing permission and opens the prompt through the helper", async () => {
    mocks.invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === "computer_permission_status") return status("granted", "not-granted");
      if (command === "computer_open_permission") {
        expect(args).toEqual({ id: "screenshots" });
        return { ...status("granted", "not-granted"), openedSettings: true, launchedHelper: true, nextStep: "Allow Screen Recording" };
      }
      throw new Error(`unexpected ${command}`);
    });
    render(<ComputerUseRows />);
    await screen.findByRole("button", { name: "Accessibility allowed" });
    const grant = screen.getByRole("button", { name: "Allow Screen Recording" });
    expect((screen.getByRole("button", { name: "Accessibility allowed" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(grant);
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("computer_open_permission", { id: "screenshots" }));
    await screen.findByText(/Waiting for the macOS prompt/);
  });

  it("explains a missing helper instead of offering grants", async () => {
    mocks.invoke.mockResolvedValue(status("not-granted", "not-granted", "TerminalX Computer Use Helper.app was not found"));
    render(<ComputerUseRows />);
    await screen.findByText(/Helper is missing/);
    expect(screen.queryByRole("button", { name: /Allow/ })).toBeNull();
  });

  it.each(["linux", "windows"])("shows read-only prerequisites on %s", async (platform) => {
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === "computer_permission_status") return { ...status("unsupported", "unsupported"), platform };
      if (command === "computer_open_permission") return { nextStep: "Desktop prerequisites\nSession requirements" };
      throw new Error(`unexpected ${command}`);
    });
    render(<ComputerUseRows />);
    await screen.findByText("Desktop prerequisites");
    expect(screen.getByText("Session requirements")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Allow|Reset permissions/ })).toBeNull();
  });

  it("resets permissions and shows the returned status", async () => {
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === "computer_permission_status") return status("granted", "granted");
      if (command === "computer_reset_permissions") return status("not-granted", "not-granted");
      throw new Error(`unexpected ${command}`);
    });
    render(<ComputerUseRows />);
    await screen.findByRole("button", { name: "Accessibility allowed" });
    fireEvent.click(screen.getByRole("button", { name: "Reset permissions" }));
    await screen.findByRole("button", { name: "Allow Accessibility" });
    await screen.findByRole("button", { name: "Allow Screen Recording" });
  });

  it("explains the new helper to someone who granted before, without claiming they did", async () => {
    mocks.invoke.mockResolvedValue({ ...status("not-granted", "not-granted"), legacyHelper: { removed: true, bundleIds: ["old"] } });
    render(<ComputerUseRows />);
    const note = await screen.findByTestId("computer-use-upgrade-note");
    expect(note.textContent).toContain("If you allowed computer use in an earlier TerminalX:");
    expect(note.textContent).toContain("\"TerminalX Computer Use Helper\"");
    expect(note.textContent).toContain("The old helper's permission has been removed.");
    expect(note.textContent).not.toContain("Remove the old helper yourself.");
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "More" }));
    expect(screen.getByText(/never TerminalX itself. If TerminalX is listed under Accessibility or Screen Recording/)).toBeTruthy();
  });

  it("asks for manual removal only when this launch's removal failed, and names both rows", async () => {
    mocks.invoke.mockResolvedValue({ ...status("granted", "granted"), legacyHelper: { removed: false, bundleIds: ["old"] } });
    render(<ComputerUseRows />);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("remove \"TerminalX Computer Use\" with the − button");
    expect(alert.textContent).toContain("Keep \"TerminalX Computer Use Helper\"");
    expect(alert.textContent).toContain("any program on this Mac can use it");
    // Nothing the person clicks, and nothing stored, makes it go away.
    expect(screen.queryByRole("button", { name: /removed/i })).toBeNull();
    expect(screen.getByTestId("computer-use-upgrade-note").textContent).not.toContain("If you allowed");
  });

  it("shows no note when everything is granted and the removal succeeded, or has not reported", async () => {
    for (const legacyHelper of [{ removed: true, bundleIds: [] }, null, undefined]) {
      mocks.invoke.mockResolvedValue({ ...status("granted", "granted"), legacyHelper });
      render(<ComputerUseRows />);
      await screen.findByRole("button", { name: "Accessibility allowed" });
      expect(screen.queryByTestId("computer-use-upgrade-note")).toBeNull();
      cleanup();
    }
    // A first-ever grant with no removal report is not told anything about earlier versions.
    mocks.invoke.mockResolvedValue(status("not-granted", "not-granted"));
    render(<ComputerUseRows />);
    await screen.findByRole("button", { name: "Allow Accessibility" });
    expect(screen.queryByTestId("computer-use-upgrade-note")).toBeNull();
  });

  it("uses single-flight chained polling so slow probes never overlap and refreshes on app resume", async () => {
    vi.useFakeTimers();
    let statusCalls = 0;
    let inFlight = 0;
    let maxConcurrent = 0;
    let resolveSlowProbe: ((value: ComputerPermissionStatus) => void) | null = null;
    let nextStatus = status("not-granted", "not-granted");

    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === "computer_permission_status") {
        statusCalls++;
        inFlight++;
        maxConcurrent = Math.max(maxConcurrent, inFlight);
        try {
          if (statusCalls === 2) {
            return await new Promise<ComputerPermissionStatus>((resolve) => {
              resolveSlowProbe = resolve;
            });
          }
          return nextStatus;
        } finally {
          inFlight--;
        }
      }
      if (command === "computer_open_permission") {
        return { ...nextStatus, openedSettings: true, launchedHelper: true, nextStep: "Allow Accessibility" };
      }
      throw new Error(`unexpected ${command}`);
    });

    render(<ComputerUseRows />);
    await act(async () => { await Promise.resolve(); });
    expect(statusCalls).toBe(1);

    fireEvent.click(screen.getByRole("button", { name: "Allow Accessibility" }));
    await act(async () => { await Promise.resolve(); });

    // First poll fires at 2000ms and stays in-flight (simulating a 2.5s+ ungranted probe).
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(statusCalls).toBe(2);
    expect(inFlight).toBe(1);

    // Even after 6000ms more (3x interval) + a window focus resume, no overlapping probe starts.
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await vi.advanceTimersByTimeAsync(6000);
    });
    expect(statusCalls).toBe(2);
    expect(maxConcurrent).toBe(1);

    // Resolve the slow probe; next poll waits a full 2000ms after completion.
    await act(async () => {
      resolveSlowProbe!(status("granted", "not-granted"));
      await Promise.resolve();
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
    expect(statusCalls).toBe(2);

    // Returning from System Settings refreshes immediately (canceling the pending poll timer) and stops polling once all granted.
    nextStatus = status("granted", "granted");
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await vi.advanceTimersByTimeAsync(150);
    });
    expect(statusCalls).toBe(3);
    expect(screen.queryByText(/Waiting for the macOS prompt/)).toBeNull();

    // No further polling after all permissions are granted.
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(statusCalls).toBe(3);
    expect(maxConcurrent).toBe(1);
  });
});
