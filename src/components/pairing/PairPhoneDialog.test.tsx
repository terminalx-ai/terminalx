import "@testing-library/dom";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/icons", () => new Proxy({}, { has: () => true, get: (_, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : prop === "__esModule" ? true : (props: Record<string, unknown>) => <svg {...props} />) }));
vi.mock("@/components/ui/tooltip", () => ({
  TooltipProvider: ({ children }: { children: import("react").ReactNode }) => children,
  WithTooltip: ({ children }: { children: import("react").ReactNode }) => children,
  Tooltip: ({ children }: { children: import("react").ReactNode }) => children,
  TooltipTrigger: ({ children }: { children: import("react").ReactNode }) => children,
  TooltipContent: () => null,
  Kbd: ({ children }: { children: import("react").ReactNode }) => <kbd data-slot="kbd">{children}</kbd>,
  KbdGroup: ({ keys }: { keys: string[] }) => <span data-slot="kbd">{keys.map((k, i) => <kbd key={i}>{k}</kbd>)}</span>,
}));

// These cover the switches as a Mac runs them, where they work.
vi.mock("@/lib/platform", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/platform")>()), isMac: true, hasSecureDialog: true }));
import type { QRCodeToDataURLOptions } from "qrcode";
import type { PairingStatus } from "@/types/pairing";
import { code, device, emptyStatus, localCode, relayReady } from "./pairingFixtures.test-utils";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  qr: vi.fn(async (_value: string, _options: QRCodeToDataURLOptions) => "data:image/png;base64,qr"),
  signIn: vi.fn(),
  signedIn: true,
  statusListener: null as null | ((event: { payload: PairingStatus }) => void),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (_name: string, listener: (event: { payload: PairingStatus }) => void) => {
    mocks.statusListener = listener;
    return () => {};
  }),
}));
vi.mock("qrcode", () => ({ default: { toDataURL: mocks.qr } }));
vi.mock("@/lib/account", () => {
  const getAccount = () => ({
    ready: true,
    busy: false,
    status: mocks.signedIn
      ? { state: "signed-in", identity: { name: "Priya", email: "priya@example.com", organization: null }, expiresAt: Date.now() + 300_000, lastError: null }
      : { state: "signed-out", lastError: null },
  });
  return { signIn: mocks.signIn, useAccount: getAccount, getAccount, subscribeAccount: () => () => {} };
});

type Pairing = typeof import("@/lib/pairing");
type Dialog = typeof import("./PairPhoneDialog");
let pairing: Pairing;
let PairPhoneDialogHost: Dialog["PairPhoneDialogHost"];

/** A fresh store with `initial` as the Mac's status, and the commands answered by `answer`. */
async function boot(initial: PairingStatus, answer: (command: string, args: Record<string, unknown>) => PairingStatus) {
  mocks.invoke.mockImplementation(async (command: string, args: Record<string, unknown> = {}) => {
    if (command === "pairing_status") return initial;
    return answer(command, args);
  });
  await act(async () => pairing.bootPairing());
}

const push = (status: PairingStatus) => act(() => mocks.statusListener!({ payload: status }));

beforeEach(async () => {
  vi.resetModules();
  mocks.invoke.mockReset();
  mocks.qr.mockClear();
  mocks.signedIn = true;
  pairing = await import("@/lib/pairing");
  ({ PairPhoneDialogHost } = await import("./PairPhoneDialog"));
}, 60_000);
afterEach(cleanup);

/** How the phone connects has a good answer already, so it is folded. */
const openConnection = () => fireEvent.click(screen.getByRole("button", { name: /^Connection/ }));

describe("Pair a phone dialog", () => {
  it("shows the code to scan and how long it lasts, with everything else folded", async () => {
    const ready = { ...emptyStatus, relay: relayReady };
    await boot(ready, (command) => {
      if (command === "pairing_generate") return { ...ready, activePairing: code() };
      throw new Error(command);
    });
    render(<PairPhoneDialogHost />);
    expect(screen.queryByRole("dialog")).toBeNull();
    act(() => pairing.openPairPhone());

    const dialog = await screen.findByRole("dialog", { name: "Pair a phone" });
    expect(within(dialog).getByText("Open TerminalX on the phone, tap Add a machine (+), and scan this.")).toBeTruthy();
    await within(dialog).findByAltText("TerminalX phone pairing QR code");
    expect(mocks.invoke).toHaveBeenCalledWith("pairing_generate", { connectionMode: "automatic" });
    expect(mocks.qr).toHaveBeenCalledWith("terminalx://pair?code=relay-code", expect.objectContaining({ margin: 4, scale: 8 }));
    expect(within(dialog).getByText(/^Expires in 4:5\d$/)).toBeTruthy();
    // Relay works, so nothing is said about it, and nobody is paired yet, so there is no list.
    expect(within(dialog).queryByTestId("relay-status")).toBeNull();
    expect(within(dialog).queryByRole("button", { name: /^Paired phones/ })).toBeNull();
    expect(within(dialog).queryByRole("radio")).toBeNull();

    openConnection();
    expect(within(dialog).getByRole("radio", { name: "Relay and nearby" }).getAttribute("aria-checked")).toBe("true");
    expect(within(dialog).getByText("Phone can be on cellular or any Wi-Fi. Nearby, it tries this computer directly first, then falls back to Relay. Every path is end-to-end encrypted.")).toBeTruthy();
    expect(within(dialog).getByRole("switch", { name: "Keep this computer awake while a phone is connected" })).toBeTruthy();
  });

  it("counts down and replaces an expired code with an expired state that cannot be scanned", async () => {
    const live = { ...emptyStatus, relay: relayReady, activePairing: code({ expiresAt: Date.now() + 1_200 }) };
    await boot(live, () => {
      throw new Error("no command expected");
    });
    act(() => pairing.openPairPhone());
    render(<PairPhoneDialogHost />);
    await screen.findByAltText("TerminalX phone pairing QR code");
    expect(screen.getByText(/^Expires in 0:0[12]$/)).toBeTruthy();
    expect(mocks.invoke).not.toHaveBeenCalledWith("pairing_generate", expect.anything());

    expect(await screen.findByText("This code has expired", {}, { timeout: 3_000 })).toBeTruthy();
    expect(screen.queryByAltText("TerminalX phone pairing QR code")).toBeNull();
    expect(screen.queryByText(/Expires in/)).toBeNull();
    expect(screen.getByRole("button", { name: "Generate a new code" }).matches(":disabled")).toBe(false);
  });

  it("generates a new code on request, and switches path to Only this network", async () => {
    const ready = { ...emptyStatus, relay: relayReady, activePairing: code() };
    let made = 0;
    await boot(ready, (command, args) => {
      if (command !== "pairing_generate") throw new Error(command);
      made++;
      return { ...ready, activePairing: args.connectionMode === "local-only" ? localCode() : code({ pairingUrl: `terminalx://pair?code=relay-${made}` }) };
    });
    act(() => pairing.openPairPhone());
    render(<PairPhoneDialogHost />);
    await screen.findByAltText("TerminalX phone pairing QR code");
    expect(made).toBe(0);

    fireEvent.click(screen.getByRole("button", { name: "Generate a new code" }));
    await waitFor(() => expect(mocks.qr).toHaveBeenLastCalledWith("terminalx://pair?code=relay-1", expect.any(Object)));
    expect(mocks.invoke).toHaveBeenLastCalledWith("pairing_generate", { connectionMode: "automatic" });

    openConnection();
    fireEvent.click(screen.getByRole("radio", { name: "Only this network" }));
    await waitFor(() => expect(mocks.qr).toHaveBeenLastCalledWith("terminalx://pair?code=local-code", expect.any(Object)));
    expect(mocks.invoke).toHaveBeenLastCalledWith("pairing_generate", { connectionMode: "local-only" });
    expect(screen.getByRole("radio", { name: "Only this network" }).getAttribute("aria-checked")).toBe("true");
    expect(screen.getByText(/Phone must be on this Wi-Fi or reach this computer through Tailscale/)).toBeTruthy();
    expect(screen.queryByTestId("relay-status")).toBeNull();
  });

  it("names the Relay problem with the one way on: this network", async () => {
    const message = "TerminalX Relay service is temporarily unavailable. Retrying automatically.";
    const down = { ...emptyStatus, relay: { phase: "offline" as const, message, attempt: 4 } };
    await boot(down, (command, args) => {
      if (command === "pairing_generate" && args.connectionMode === "local-only") return { ...down, activePairing: localCode() };
      throw new Error(`${command} ${String(args.connectionMode)}`);
    });
    act(() => pairing.openPairPhone());
    render(<PairPhoneDialogHost />);
    await screen.findByRole("dialog");

    expect(screen.getByText(message)).toBeTruthy();
    // No code can be made, so nothing offers to.
    expect(screen.queryByRole("button", { name: "Generate a new code" })).toBeNull();
    expect(mocks.invoke).not.toHaveBeenCalledWith("pairing_generate", expect.anything());

    fireEvent.click(screen.getByRole("button", { name: "Use this network" }));
    await screen.findByAltText("TerminalX phone pairing QR code");
    expect(mocks.invoke).toHaveBeenCalledWith("pairing_generate", { connectionMode: "local-only" });
    expect(screen.queryByText(message)).toBeNull();

    // Relay comes back: the Relay path can make a code again.
    push({ ...down, relay: relayReady, activePairing: localCode() });
    openConnection();
    fireEvent.click(screen.getByRole("radio", { name: "Relay and nearby" }));
    expect(screen.queryByTestId("relay-status")).toBeNull();
  });

  it("makes the Relay code by itself once Relay comes back while the dialog is open", async () => {
    const connecting = { ...emptyStatus, relay: { phase: "connecting" as const, message: null, attempt: 1 } };
    await boot(connecting, (command, args) => {
      if (command === "pairing_generate" && args.connectionMode === "automatic") return { ...connecting, relay: relayReady, activePairing: code() };
      throw new Error(`${command} ${String(args.connectionMode)}`);
    });
    act(() => pairing.openPairPhone());
    render(<PairPhoneDialogHost />);
    await screen.findByText("Relay is connecting…");
    expect(screen.getByText("It appears here once Relay is ready.")).toBeTruthy();
    expect(mocks.invoke).not.toHaveBeenCalledWith("pairing_generate", expect.anything());

    push({ ...connecting, relay: relayReady });
    await screen.findByAltText("TerminalX phone pairing QR code");
    expect(mocks.invoke).toHaveBeenCalledWith("pairing_generate", { connectionMode: "automatic" });
    expect(mocks.invoke.mock.calls.filter(([command]) => command === "pairing_generate")).toHaveLength(1);
  });

  it("asks a signed-out person to sign in for Relay", async () => {
    mocks.signedIn = false;
    await boot({ ...emptyStatus, relay: relayReady }, (command) => {
      throw new Error(command);
    });
    act(() => pairing.openPairPhone());
    render(<PairPhoneDialogHost />);
    await screen.findByRole("dialog");
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(mocks.signIn).toHaveBeenCalled();
    expect(mocks.invoke).not.toHaveBeenCalledWith("pairing_generate", expect.anything());
  });

  it("offers remote control where it is off, and makes the code once it is on", async () => {
    const off = { ...emptyStatus, relay: relayReady, remoteControl: false };
    let refuse = true;
    await boot(off, (command, args) => {
      if (command === "pairing_set_remote_control") {
        if (refuse) throw new Error("The port is in use.");
        return { ...off, remoteControl: args.enabled === true };
      }
      if (command === "pairing_generate") return { ...off, remoteControl: true, activePairing: code() };
      throw new Error(command);
    });
    act(() => pairing.openPairPhone());
    render(<PairPhoneDialogHost />);
    const dialog = await screen.findByRole("dialog", { name: "Pair a phone" });
    expect(within(dialog).getByText("Phones cannot control this computer yet.")).toBeTruthy();
    // Nothing that cannot work yet: no code, no path to choose, and no code was asked for.
    expect(within(dialog).queryByTestId("pairing-code")).toBeNull();
    expect(within(dialog).queryByRole("button", { name: /^Connection/ })).toBeNull();
    expect(mocks.invoke).not.toHaveBeenCalledWith("pairing_generate", expect.anything());

    const turnOn = within(dialog).getByRole("button", { name: "Turn on remote control" });
    await act(async () => fireEvent.click(turnOn));
    expect((await within(dialog).findByRole("alert")).textContent).toContain("The port is in use.");

    refuse = false;
    await act(async () => fireEvent.click(turnOn));
    await within(dialog).findByAltText("TerminalX phone pairing QR code");
    expect(mocks.invoke).toHaveBeenCalledWith("pairing_set_remote_control", { enabled: true });
    expect(mocks.invoke).toHaveBeenCalledWith("pairing_generate", { connectionMode: "automatic" });
    expect(within(dialog).getByText("Open TerminalX on the phone, tap Add a machine (+), and scan this.")).toBeTruthy();
  });

  it("keeps a code error beside Generate a new code until a retry succeeds", async () => {
    const message = "Another program is using port 6768. Close it and retry.";
    const ready = { ...emptyStatus, relay: relayReady };
    let busyPort = true;
    await boot(ready, (command) => {
      if (command !== "pairing_generate") throw new Error(command);
      if (busyPort) throw new Error(message);
      return { ...ready, activePairing: localCode() };
    });
    render(<PairPhoneDialogHost />);
    act(() => pairing.openPairPhone());
    await screen.findByRole("dialog");
    openConnection();
    fireEvent.click(screen.getByRole("radio", { name: "Only this network" }));
    expect((await screen.findByRole("alert")).textContent).toBe(message);
    busyPort = false;
    fireEvent.click(screen.getByRole("button", { name: "Generate a new code" }));
    await screen.findByAltText("TerminalX phone pairing QR code");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("switches keep-awake through the Mac", async () => {
    const ready = { ...emptyStatus, relay: relayReady, activePairing: code() };
    await boot(ready, (command, args) => {
      if (command === "pairing_set_keep_awake") return { ...ready, keepAwake: args.enabled as boolean };
      throw new Error(command);
    });
    act(() => pairing.openPairPhone());
    render(<PairPhoneDialogHost />);
    await screen.findByRole("dialog");
    openConnection();
    const toggle = await screen.findByRole("switch", { name: "Keep this computer awake while a phone is connected" });
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(toggle);
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("pairing_set_keep_awake", { enabled: false }));
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    // U-43: ticking countdown must not have aria-live="polite" directly on it.
    const ticking = screen.getByText(/^Expires in /);
    expect(ticking.getAttribute("aria-live")).toBeNull();
  });
});

describe("approval prompt", () => {
  let waiting: PairingStatus;
  beforeEach(() => {
    const request = { requestId: "req-1", deviceId: "phone-2", fingerprint: "CEF4·2468·FE26·9E4B", transport: "relay" as const, fromAccount: false, requestedAt: Date.now(), expiresAt: Date.now() + 118_000 };
    waiting = { ...emptyStatus, relay: relayReady, activePairing: code(), pendingApproval: request };
  });

  it("opens by itself with the fingerprint, and Approve calls the Mac", async () => {
    await boot({ ...emptyStatus, relay: relayReady, activePairing: code() }, (command, args) => {
      if (command === "pairing_approve") return { ...emptyStatus, relay: relayReady, devices: [device({ id: "phone-2", fingerprint: "CEF4·2468·FE26·9E4B", approvedAt: "2026-11-12T10:00:00Z", connection: { transport: "relay", since: "2026-11-12T10:00:00Z" } })] };
      throw new Error(`${command} ${JSON.stringify(args)}`);
    });
    render(<PairPhoneDialogHost />);
    expect(screen.queryByRole("dialog")).toBeNull();
    push(waiting);

    const prompt = await screen.findByRole("group", { name: "Approve this phone" });
    // Named in full, shown as two lines of two groups.
    const fingerprint = within(prompt).getByLabelText("Fingerprint CEF4·2468·FE26·9E4B");
    expect(Array.from(fingerprint.children, (line) => line.textContent)).toEqual(["CEF4·2468", "FE26·9E4B"]);
    expect(within(prompt).getByText(/Scanned through TerminalX Relay · declines in 1:5\d/)).toBeTruthy();
    expect(screen.queryByAltText("TerminalX phone pairing QR code")).toBeNull();
    // One step at a time: the question is all there is.
    expect(screen.getByRole("dialog", { name: "Is this your phone?" })).toBeTruthy();
    expect(within(prompt).getByText("Does the phone show these same characters?")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Connection/ })).toBeNull();

    fireEvent.click(within(prompt).getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("pairing_approve", { requestId: "req-1" }));
    await waitFor(() => expect(screen.queryByRole("group", { name: "Approve this phone" })).toBeNull());
    // Opened by the request alone: it closes once the phone is paired.
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("Decline calls the Mac and leaves the dialog offering a new code", async () => {
    await boot(waiting, (command, args) => {
      if (command === "pairing_decline") return { ...emptyStatus, relay: relayReady };
      throw new Error(`${command} ${JSON.stringify(args)}`);
    });
    act(() => pairing.openPairPhone());
    render(<PairPhoneDialogHost />);
    const prompt = await screen.findByRole("group", { name: "Approve this phone" });
    fireEvent.click(within(prompt).getByRole("button", { name: "Decline" }));
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("pairing_decline", { requestId: "req-1" }));
    await waitFor(() => expect(screen.queryByRole("group", { name: "Approve this phone" })).toBeNull());
    expect(screen.getByRole("button", { name: "Generate a new code" })).toBeTruthy();
    expect(mocks.invoke).not.toHaveBeenCalledWith("pairing_approve", expect.anything());
    // Declining leaves the choice to the person: no new code is made behind their back.
    expect(mocks.invoke).not.toHaveBeenCalledWith("pairing_generate", expect.anything());
  });

  it("closing the dialog while a phone waits declines it", async () => {
    await boot(waiting, (command, args) => {
      if (command === "pairing_decline") return { ...emptyStatus, relay: relayReady };
      throw new Error(`${command} ${JSON.stringify(args)}`);
    });
    render(<PairPhoneDialogHost />);
    await screen.findByRole("group", { name: "Approve this phone" });
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("pairing_decline", { requestId: "req-1" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(mocks.invoke).not.toHaveBeenCalledWith("pairing_approve", expect.anything());
  });

  it("says that a phone came through the account, and has Decline under the finger", async () => {
    await boot({ ...waiting, activePairing: null, pendingApproval: { ...waiting.pendingApproval!, fromAccount: true } }, (command) => {
      if (command === "pairing_decline") return { ...emptyStatus, relay: relayReady };
      throw new Error(command);
    });
    render(<PairPhoneDialogHost />);
    const prompt = await screen.findByRole("group", { name: "Approve this phone" });
    expect(screen.getByRole("dialog", { name: "Let this phone in?" })).toBeTruthy();
    expect(screen.getByText("It is signed in to your account and wants to use this computer.")).toBeTruthy();
    expect(within(prompt).getByText(/Came through TerminalX Relay · declines in/)).toBeTruthy();
    // It scanned nothing: no word of how to.
    expect(screen.queryByText(/scan this/)).toBeNull();
    expect(screen.queryByText(/^Scanned/)).toBeNull();
    const decline = within(prompt).getByRole("button", { name: "Decline" });
    await waitFor(() => expect(document.activeElement).toBe(decline));
    fireEvent.click(decline);
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("pairing_decline", { requestId: "req-1" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("shows why an answer failed", async () => {
    await boot(waiting, () => {
      throw new Error("The approval request has expired.");
    });
    render(<PairPhoneDialogHost />);
    const prompt = await screen.findByRole("group", { name: "Approve this phone" });
    fireEvent.click(within(prompt).getByRole("button", { name: "Approve" }));
    expect((await screen.findByRole("alert")).textContent).toBe("The approval request has expired.");
  });
});

describe("phones let in before they were asked about", () => {
  const old = device({ id: "old", label: "Old phone", provenance: "automatic", createdAt: "2026-09-03T00:00:00Z" });
  const recent = device({ id: "recent", label: "Recent phone", provenance: "automatic", createdAt: "2026-12-21T00:00:00Z" });
  const approved = device({ id: "approved", label: "Approved phone", provenance: "automatic", approvedAt: "2026-12-26T00:00:00Z" });
  const scanned = device({ id: "scanned", label: "Scanned phone" });
  beforeEach(() => localStorage.removeItem("raccoon.accountPhonesReviewed"));

  it("shows them once, the newest first, each with its way out", async () => {
    await boot({ ...emptyStatus, devices: [old, approved, recent, scanned] }, (command) => {
      if (command === "pairing_revoke") return { ...emptyStatus, devices: [old, approved, scanned] };
      throw new Error(command);
    });
    const view = render(<PairPhoneDialogHost />);
    await screen.findByRole("dialog", { name: "These phones are let in. All yours?" });
    expect(screen.getAllByTestId("paired-device").map((row) => /(\w+) phone/.exec(row.textContent!)![1])).toEqual(["Recent", "Old"]);
    expect(screen.getAllByTestId("paired-device")[0].textContent).toMatch(/^Recent phoneLet in /);
    expect(document.activeElement?.textContent).toBe("All mine");
    fireEvent.click(screen.getByRole("button", { name: "Revoke Recent phone" }));
    fireEvent.click(within(await screen.findByRole("alertdialog", { name: "Revoke Recent phone?" })).getByRole("button", { name: "Revoke" }));
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("pairing_revoke", { deviceId: "recent" }));
    await screen.findByRole("dialog", { name: "This phone is let in. Is it yours?" });
    fireEvent.click(screen.getByRole("button", { name: "It is mine" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    view.unmount();
    render(<PairPhoneDialogHost />);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("comes back at the next start where it was only closed", async () => {
    await boot({ ...emptyStatus, devices: [old] }, (command) => { throw new Error(command); });
    const view = render(<PairPhoneDialogHost />);
    fireEvent.keyDown(await screen.findByRole("dialog"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    view.unmount();
    render(<PairPhoneDialogHost />);
    await screen.findByRole("dialog", { name: "This phone is let in. Is it yours?" });
  });

  it("says nothing where every phone was scanned or approved", async () => {
    await boot({ ...emptyStatus, devices: [approved, scanned] }, (command) => { throw new Error(command); });
    render(<PairPhoneDialogHost />);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("lets a waiting phone's question go first", async () => {
    const pendingApproval = { requestId: "req-1", deviceId: "new", fingerprint: "CEF4·2468·FE26·9E4B", transport: "relay" as const, fromAccount: true, requestedAt: Date.now(), expiresAt: Date.now() + 118_000 };
    await boot({ ...emptyStatus, devices: [old], pendingApproval }, (command) => { throw new Error(command); });
    render(<PairPhoneDialogHost />);
    await screen.findByRole("group", { name: "Approve this phone" });
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
  });
});
