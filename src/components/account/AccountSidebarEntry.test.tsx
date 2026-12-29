import { act, cleanup, fireEvent, render as baseRender, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PairingStatus } from "@/types/pairing";

const mocks = vi.hoisted(() => ({ invoke: vi.fn(), open: vi.fn(), listener: null as null | ((event: { payload: PairingStatus }) => void) }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async (_event, listener) => { mocks.listener = listener; return () => {}; }) }));
const access = vi.hoisted(() => ({
  plans: false,
  signingIn: false,
  unreadable: false,
  lastError: null as string | null,
  privacy: { ready: true, enabled: false, managed: false },
}));
vi.mock("@/lib/dataPrivacy", async (original) => ({
  ...await original<typeof import("@/lib/dataPrivacy")>(),
  useDataPrivacy: () => access.privacy,
}));
vi.mock("@/lib/account", () => ({
  signIn: vi.fn(), signOut: vi.fn(), openPasteLink: vi.fn(), cancelSignIn: vi.fn(), refreshAccount: vi.fn(),
  // Read by the app's key handling, which a key press in a menu reaches.
  getAccount: () => ({ ready: true, busy: false, status: { state: "signed-out", identity: null, organizations: [] } }),
  useAccount: () => access.signingIn
    ? { ready: true, busy: false, status: { state: "signing-in", identity: null, lastError: null } }
    : access.unreadable
      ? {
          ready: true,
          busy: false,
          status: { state: "signed-out", identity: null, sessionUnreadable: true, lastError: access.lastError },
        }
      : ({
          ready: true, busy: false,
          status: {
            state: "signed-in", identity: { name: "Ada", email: "ada@example.invalid", organizationId: "org-a" },
            lastError: access.lastError,
            organizations: access.plans ? [{ id: "org-a", plan: { plan: "free" } }] : [],
          },
        }),
}));

const switching = vi.hoisted(() => ({ on: false, switchOrganization: vi.fn() }));
vi.mock("@/lib/organizationVisibilityGate", () => ({ useOrganizationSwitchingEnabled: () => switching.on, organizationSwitchingEnabled: () => switching.on }));
vi.mock("@/lib/organizationVisibility", () => ({
  organizationName: (org: { name: string }) => org.name,
  organizationSwitchTargets: () => [{ id: "org-a", org: { id: "org-a", name: "Acme" } }, { id: "@only-this-mac", org: null }, { id: "org-b", org: { id: "org-b", name: "Beta" } }],
  switchOrganization: switching.switchOrganization,
  useOrganizationVisibility: () => ({ selectedOrganization: "org-a" }),
}));

import { bootPairing } from "@/lib/pairing";
import { getPrefs, setPrefs } from "@/lib/prefs";
import { AccountSidebarEntry } from "./AccountSidebarEntry";
import { TooltipProvider } from "@/components/ui/tooltip";

/** What the control's hint says: the app tooltip on the icon-only control, the native title on the wide one. */
async function hintOf(control: HTMLElement, compact: boolean): Promise<string | null> {
  if (!compact) return control.getAttribute("title");
  fireEvent.focus(control);
  return (await screen.findByRole("tooltip")).textContent;
}

const render = (ui: Parameters<typeof baseRender>[0], options?: Parameters<typeof baseRender>[1]) => baseRender(ui, { wrapper: TooltipProvider, ...options });

const connected: PairingStatus = { relay: { phase: "connected", message: "Connected", attempt: 0 }, host: null, devices: [], activePairing: null, pendingApproval: null, remoteControl: true, keepAwake: true, guestsMayApprovePermissions: false, lastError: null, accountListing: { state: "listed" } };
const reason = "The Relay connection timed out. Retrying automatically. You can use LAN meanwhile.";
const offline: PairingStatus = { ...connected, relay: { phase: "offline", message: reason, attempt: 12 } };
const publish = (payload: PairingStatus) => act(() => mocks.listener!({ payload }));

beforeAll(async () => {
  mocks.invoke.mockResolvedValue(connected);
  await bootPairing();
});
beforeEach(() => {
  vi.clearAllMocks();
  access.plans = false;
  access.signingIn = false;
  access.unreadable = false;
  access.lastError = null;
  access.privacy.enabled = false;
});
afterEach(() => { cleanup(); vi.clearAllMocks(); vi.useRealTimers(); });

it("switches the organization from the account menu", async () => {
  switching.on = true;
  setPrefs({ organizationDisplay: "one" });
  try {
    render(<AccountSidebarEntry onOpenAccount={vi.fn()} />);
    const account = screen.getByRole("button", { name: /Ada/ });
    act(() => account.focus());
    fireEvent.keyDown(account, { key: "Enter" });
    const trigger = await screen.findByRole("menuitem", { name: "Switch organization" });
    act(() => trigger.focus());
    fireEvent.keyDown(trigger, { key: "ArrowRight" });
    const choices = await screen.findAllByRole("menuitemradio");
    expect(choices.map((choice) => [choice.textContent, choice.getAttribute("aria-checked")])).toEqual([["All organizations", "false"], ["Acme", "true"], [expect.stringMatching(/^Only this /), "false"], ["Beta", "false"]]);
    fireEvent.click(choices[3]);
    expect(switching.switchOrganization).toHaveBeenCalledWith("org-b");
    // And the way back to seeing them all.
    act(() => account.focus());
    fireEvent.keyDown(account, { key: "Enter" });
    const again = await screen.findByRole("menuitem", { name: "Switch organization" });
    act(() => again.focus());
    fireEvent.keyDown(again, { key: "ArrowRight" });
    fireEvent.click(await screen.findByRole("menuitemradio", { name: "All organizations" }));
    expect(getPrefs().organizationDisplay).toBe("all");
  } finally { switching.on = false; setPrefs({ organizationDisplay: "all" }); }
});

it("explains a drop on hover and retries through the native supervisor without opening Account", async () => {
  publish(offline);
  let resolve!: (status: PairingStatus) => void;
  mocks.invoke.mockImplementation(() => new Promise<PairingStatus>((done) => { resolve = done; }));
  render(<AccountSidebarEntry onOpenAccount={mocks.open} />);
  const trigger = screen.getByRole("button", { name: "Relay unavailable" });
  fireEvent.pointerEnter(trigger);
  expect(await screen.findByRole("dialog", { name: "Relay connection" })).toBeTruthy();
  expect(screen.getByText(reason)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(mocks.invoke).toHaveBeenCalledExactlyOnceWith("pairing_retry_relay");
  expect(mocks.open).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "Retrying…" }).matches(":disabled")).toBe(true);
  await act(async () => resolve({ ...offline, relay: { ...offline.relay, phase: "connecting", attempt: 13 } }));
  expect(screen.getByText(reason)).toBeTruthy();
  // Back up, the sidebar has nothing to say about Relay: the line goes, and the entry is the name alone.
  publish(connected);
  expect(screen.queryByText(reason)).toBeNull();
  expect(screen.queryByRole("button", { name: /^Relay/ })).toBeNull();
  expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
});

it("supports keyboard access and shows retry errors with another retry", async () => {
  publish(offline);
  mocks.invoke.mockRejectedValueOnce(new Error("Retry could not reach the local runtime."));
  render(<AccountSidebarEntry onOpenAccount={mocks.open} />);
  fireEvent.focus(screen.getByRole("button", { name: "Relay unavailable" }));
  fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
  expect((await screen.findByRole("alert")).textContent).toBe("Retry could not reach the local runtime.");
  await waitFor(() => expect(screen.getByRole("button", { name: "Retry" }).matches(":disabled")).toBe(false));
  publish(connected);
  expect(screen.queryByRole("alert")).toBeNull();
});

it("is one line, the name alone, while Relay is unconfigured or connected", async () => {
  for (const relay of [{ phase: "off" as const, message: null, attempt: 0 }, connected.relay, { phase: "connecting" as const, message: null, attempt: 0 }]) {
    publish({ ...connected, relay });
    render(<AccountSidebarEntry onOpenAccount={mocks.open} />);
    expect(screen.queryByRole("button", { name: /^Relay/ })).toBeNull();
    fireEvent.keyDown(screen.getByRole("button", { name: "Ada" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Settings" }));
    cleanup();
  }
  expect(mocks.open).toHaveBeenCalledTimes(3);
});

it("shows the person's picture from the sign-in service in place of their initial", async () => {
  const { AccountAvatar } = await import("./AccountAvatar");
  const { container, rerender } = render(<AccountAvatar identity={{ name: "Ada", email: "a@x.io", organization: null, picture: "https://img.example/ada.png" }} />);
  const picture = screen.getByTestId("account-picture");
  expect(picture.getAttribute("src")).toBe("https://img.example/ada.png");
  // One that will not load gives way to the GitHub picture for the email, then to the initial.
  fireEvent.error(picture);
  const github = screen.getByTestId("account-picture");
  expect(github.getAttribute("src")).toBe("https://avatars.githubusercontent.com/u/e?email=a%40x.io&s=64");
  fireEvent.error(github);
  expect(container.textContent).toBe("A");
  // Without one from the sign-in service, GitHub's is tried first.
  rerender(<AccountAvatar identity={{ name: "Bo", email: "b@x.io", organization: null }} />);
  expect(screen.getByTestId("account-picture").getAttribute("src")).toContain("email=b%40x.io");
});

it("removes the plan entry from an open account menu when privacy is enabled", async () => {
  publish(connected);
  access.plans = true;
  const view = render(<AccountSidebarEntry onOpenAccount={mocks.open} />);
  fireEvent.keyDown(screen.getByRole("button", { name: "Ada" }), { key: "Enter" });
  await screen.findByRole("menuitem", { name: /Upgrade to Pro/ });
  expect(screen.getByText("free")).toBeTruthy();
  access.privacy.enabled = true;
  view.rerender(<AccountSidebarEntry onOpenAccount={mocks.open} />);
  expect(screen.queryByRole("menuitem", { name: /Upgrade to Pro/ })).toBeNull();
  expect(screen.queryByText("free")).toBeNull();
});

it("logs out from the account menu after confirmation", async () => {
  const { signOut } = await import("@/lib/account");
  publish(connected);
  render(<AccountSidebarEntry onOpenAccount={mocks.open} />);
  fireEvent.keyDown(screen.getByRole("button", { name: "Ada" }), { key: "Enter" });
  expect(await screen.findByText("ada@example.invalid")).toBeTruthy();
  fireEvent.click(screen.getByRole("menuitem", { name: "Log out" }));
  expect(signOut).not.toHaveBeenCalled();
  fireEvent.click(await screen.findByRole("button", { name: "Log out" }));
  expect(signOut).toHaveBeenCalledOnce();
  expect(mocks.open).not.toHaveBeenCalled();
});

it("opens the same account menu, with Log out, from the quiet footer's compact icon", async () => {
  const { signOut } = await import("@/lib/account");
  publish(connected);
  render(<AccountSidebarEntry onOpenAccount={mocks.open} compact />);
  const trigger = screen.getByRole("button", { name: "Account" });
  expect(trigger.className).toContain("focus-visible:ring-inset");
  // The icon alone: the name is not drawn beside it.
  expect(screen.queryByText("Ada")).toBeNull();
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: "mouse" });
  expect(await screen.findByText("ada@example.invalid")).toBeTruthy();
  fireEvent.click(screen.getByRole("menuitem", { name: "Log out" }));
  fireEvent.click(await screen.findByRole("button", { name: "Log out" }));
  expect(signOut).toHaveBeenCalledOnce();
});

describe.each([false, true])("a sign-in waiting on the browser (compact: %s)", (compact) => {
  const entry = () => (compact ? screen.getByTestId("sidebar-account-compact") : screen.getByRole("button", { name: /Finish signing in/ }));

  it("says it is waiting, and its menu reopens the sign-in page or cancels it", async () => {
    const account = await import("@/lib/account");
    access.signingIn = true;
    render(<AccountSidebarEntry onOpenAccount={mocks.open} compact={compact} />);
    expect(await hintOf(entry(), compact)).toBe("Waiting for sign-in in your browser");
    fireEvent.keyDown(entry(), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Reopen the sign-in page" }));
    expect(account.signIn).toHaveBeenCalledOnce();
    fireEvent.keyDown(entry(), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Cancel sign-in" }));
    expect(account.cancelSignIn).toHaveBeenCalledOnce();
    expect(mocks.open).not.toHaveBeenCalled();
  });

  it("keeps the dev app's paste-link dialog one step away", async () => {
    const account = await import("@/lib/account");
    access.signingIn = true;
    render(<AccountSidebarEntry onOpenAccount={mocks.open} compact={compact} />);
    fireEvent.keyDown(entry(), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Paste the sign-in link" }));
    expect(account.openPasteLink).toHaveBeenCalledOnce();
    expect(account.signIn).not.toHaveBeenCalled();
  });

  it("opens the menu once when the app is back in focus after 20 seconds of waiting", async () => {
    vi.useFakeTimers();
    access.signingIn = true;
    render(<AccountSidebarEntry onOpenAccount={mocks.open} compact={compact} />);
    act(() => { vi.advanceTimersByTime(10_000); globalThis.dispatchEvent(new Event("focus")); });
    expect(screen.queryByRole("menuitem", { name: "Cancel sign-in" })).toBeNull();
    act(() => { vi.advanceTimersByTime(10_000); globalThis.dispatchEvent(new Event("focus")); });
    expect(screen.getByRole("menuitem", { name: "Cancel sign-in" })).toBeTruthy();
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    act(() => { vi.advanceTimersByTime(60_000); globalThis.dispatchEvent(new Event("focus")); });
    expect(screen.queryByRole("menuitem", { name: "Cancel sign-in" })).toBeNull();
  });
});

describe.each([false, true])("unreadable saved session and signed-in persistence warning (compact: %s)", (compact) => {
  it("shows a distinct Session locked / Retry state and calls refreshAccount on click", async () => {
    const account = await import("@/lib/account");
    let resolveRetry!: () => void;
    vi.mocked(account.refreshAccount).mockImplementationOnce(() => new Promise<void>((resolve) => { resolveRetry = resolve; }));
    access.unreadable = true;
    access.lastError = "The saved TerminalX account session could not be read from macOS Keychain.";
    render(<AccountSidebarEntry onOpenAccount={mocks.open} compact={compact} />);

    expect(screen.queryByRole("button", { name: "Sign in" })).toBeNull();
    const trigger = compact
      ? screen.getByTestId("sidebar-account-compact")
      : screen.getByTestId("sidebar-account-unreadable");
    expect(await hintOf(trigger, compact)).toBe(access.lastError);
    if (!compact) {
      expect(trigger.textContent).toContain("Session locked");
      expect(trigger.textContent).toContain("Retry");
    }

    fireEvent.click(trigger);
    expect(account.refreshAccount).toHaveBeenCalledOnce();
    expect(trigger.matches(":disabled")).toBe(true);
    await act(async () => resolveRetry());
    expect(trigger.matches(":disabled")).toBe(false);
  });

  it("shows a subtle warning indicator and tooltip when a signed-in session has a lastError", async () => {
    publish(connected);
    access.lastError = "Signed in for this run, but macOS Keychain could not save the session.";
    render(<AccountSidebarEntry onOpenAccount={mocks.open} compact={compact} />);

    expect(screen.getByTestId("sidebar-account-warning")).toBeTruthy();
    const trigger = compact
      ? screen.getByRole("button", { name: "Account" })
      : screen.getByRole("button", { name: "Ada" });
    expect(await hintOf(trigger, compact)).toContain(access.lastError);
    fireEvent.keyDown(trigger, { key: "Enter" });
    expect((await screen.findByRole("alert")).textContent).toBe(access.lastError);
  });
});
