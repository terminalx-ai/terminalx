import "@testing-library/dom";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PairingStatus } from "@/types/pairing";
import { code, device, emptyStatus, relayReady } from "@/components/pairing/pairingFixtures.test-utils";
import { dismissError, getErrorToasts } from "@/lib/errorToasts";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  qr: vi.fn(async () => "data:image/png;base64,qr"),
  listeners: new Map<string, (event: { payload: unknown }) => void>(),
}));

vi.mock("@/lib/platform", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/platform")>()), isMac: true, thisComputer: "this Mac" }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (event: string, handler: (payload: { payload: unknown }) => void) => {
    mocks.listeners.set(event, handler);
    return () => { mocks.listeners.delete(event); };
  }),
}));
vi.mock("qrcode", () => ({ default: { toDataURL: mocks.qr } }));
vi.mock("@/lib/account", () => ({
  signIn: vi.fn(),
  useAccount: () => ({
    ready: true,
    busy: false,
    status: { state: "signed-in", identity: { name: "Priya", email: "priya@example.com", organization: null }, expiresAt: Date.now() + 300_000, lastError: null },
  }),
}));

const pairing = await import("@/lib/pairing");
const { defaultShareSettings } = await import("@/lib/localSharing");
const { DevicesTab } = await import("./DevicesTab");
const { PairPhoneDialogHost } = await import("@/components/pairing/PairPhoneDialog");

afterEach(() => {
  cleanup();
  for (const toast of getErrorToasts()) dismissError(toast.id);
});

async function pushStatus(status: PairingStatus) {
  await act(async () => {
    mocks.listeners.get("pairing_status")?.({ payload: status });
  });
}

describe("Settings → Devices", () => {
  it("opens the Pair a phone dialog and lists paired devices with their fingerprints", async () => {
    const status: PairingStatus = { ...emptyStatus, remoteControl: true, relay: relayReady, devices: [device({ connection: { transport: "relay", since: "2026-11-12T09:00:00Z" } })] };
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === "pairing_status") return status;
      if (command === "pairing_generate") return { ...status, activePairing: code() };
      if (command === "pairing_revoke") return { ...status, devices: [] };
      throw new Error(`Unexpected command: ${command}`);
    });
    await act(async () => pairing.bootPairing());
    await pushStatus(status);
    render(
      <>
        <DevicesTab />
        <PairPhoneDialogHost />
      </>,
    );
    expect(screen.getByText("Priya's iPhone")).toBeTruthy();
    expect(screen.getByText("Connected now · through TerminalX Relay")).toBeTruthy();
    expect(screen.getByText("7F3A·91C2·4E08·B6D1")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Pair a phone…" }));
    await screen.findByRole("dialog", { name: "Pair a phone" });
    await screen.findByAltText("TerminalX phone pairing QR code");
    expect(mocks.invoke).toHaveBeenCalledWith("pairing_generate", { connectionMode: "automatic" });
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    fireEvent.click(screen.getByRole("button", { name: "Revoke Priya's iPhone" }));
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Revoke" }));
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("pairing_revoke", { deviceId: "phone-1" }));
    expect(await screen.findByText("No paired devices")).toBeTruthy();
  });

  it("disables pairing while Allow remote control is off and shows failure + retry when turning it on fails", async () => {
    const offStatus: PairingStatus = { ...emptyStatus, remoteControl: false, devices: [device()] };
    let attempts = 0;
    mocks.invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === "pairing_status") return offStatus;
      if (command === "pairing_set_remote_control" && args?.enabled === true) {
        attempts += 1;
        if (attempts === 1) {
          throw new Error("TerminalX Relay did not answer in time.");
        }
        return { ...offStatus, remoteControl: true, relay: relayReady };
      }
      if (command === "pairing_set_remote_control" && args?.enabled === false) {
        return offStatus;
      }
      throw new Error(`Unexpected command: ${command}`);
    });
    await act(async () => pairing.bootPairing());
    await pushStatus(offStatus);

    render(<DevicesTab />);

    const remoteSwitch = screen.getByRole("switch", { name: "Allow remote control" });
    expect(remoteSwitch.getAttribute("aria-checked")).toBe("false");
    expect(screen.getByText("Turn on remote control first.")).toBeTruthy();
    const pairButton = screen.getByRole("button", { name: "Pair a phone…" });
    expect((pairButton as HTMLButtonElement).disabled).toBe(true);

    // Turning on fails: switch stays off, inline error & toast appear.
    fireEvent.click(remoteSwitch);
    const alert = await screen.findByTestId("remote-control-error");
    expect(alert.textContent).toContain("Couldn't turn remote control on. Try again.");
    expect(alert.textContent).toContain("TerminalX Relay did not answer in time.");
    expect(remoteSwitch.getAttribute("aria-checked")).toBe("false");

    const toasts = getErrorToasts();
    expect(toasts).toHaveLength(1);
    expect(toasts[0].title).toBe("Couldn't turn remote control on");
    expect(toasts[0].action).toContain("Paired phones stay paired and reconnect once remote control is on");
    expect(toasts[0].cause).toBe("TerminalX Relay did not answer in time.");

    // Clicking "Try again" retries and succeeds, clearing the error and enabling pairing.
    fireEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(remoteSwitch.getAttribute("aria-checked")).toBe("true"));
    expect(screen.queryByTestId("remote-control-error")).toBeNull();
    expect(getErrorToasts()).toHaveLength(0);
    expect((screen.getByRole("button", { name: "Pair a phone…" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("toggles keep awake and guests may approve permissions, updating default share settings", async () => {
    const initial: PairingStatus = { ...emptyStatus, remoteControl: true, keepAwake: true, guestsMayApprovePermissions: false };
    mocks.invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === "pairing_status") return initial;
      if (command === "pairing_set_keep_awake") return { ...pairing.getPairing().status, keepAwake: Boolean(args?.enabled) };
      if (command === "pairing_set_guests_may_approve") return { ...pairing.getPairing().status, guestsMayApprovePermissions: Boolean(args?.enabled) };
      throw new Error(`Unexpected command: ${command}`);
    });
    await act(async () => pairing.bootPairing());
    await pushStatus(initial);

    render(<DevicesTab />);

    const keepAwakeSwitch = screen.getByRole("switch", { name: /Keep .* awake while a phone is connected/ });
    expect(keepAwakeSwitch.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(keepAwakeSwitch);
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("pairing_set_keep_awake", { enabled: false }));
    expect(keepAwakeSwitch.getAttribute("aria-checked")).toBe("false");

    const guestsSwitch = screen.getByRole("switch", { name: "Guests may approve permissions" });
    expect(guestsSwitch.getAttribute("aria-checked")).toBe("false");
    expect(defaultShareSettings().canApprove).toBe(false);

    fireEvent.click(guestsSwitch);
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("pairing_set_guests_may_approve", { enabled: true }));
    expect(guestsSwitch.getAttribute("aria-checked")).toBe("true");
    expect(defaultShareSettings().canApprove).toBe(true);
  });
});
