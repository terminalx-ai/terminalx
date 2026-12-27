import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  openUrl: vi.fn(async () => undefined),
  getIdentifier: vi.fn(async () => "com.terminalx.next"),
  invoke: vi.fn<(cmd: string) => Promise<unknown>>(async () => { throw new Error("not mocked"); }),
}));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: mocks.openUrl }));
vi.mock("@tauri-apps/api/app", () => ({ getIdentifier: mocks.getIdentifier }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));

const {
  NotificationsOffCard,
  NotificationSettingsStatusCard,
  showNotificationsOff,
  notificationsOffHidden,
  resetNotificationsOffForTest,
} = await import("./NotificationsOffCard");

afterEach(() => {
  cleanup();
  act(() => resetNotificationsOffForTest());
  mocks.openUrl.mockReset().mockResolvedValue(undefined);
  mocks.invoke.mockReset().mockRejectedValue(new Error("not mocked"));
  delete window.__TERMINALX_PLATFORM__;
});

const raise = (sessionTitle = "Show the diff inside edit approvals") => act(() => showNotificationsOff({ sessionId: "s1", sessionTitle }));

describe("Notifications are off for TerminalX", () => {
  it("shows nothing until a session needing the reader finds notifications off", () => {
    render(<NotificationsOffCard />);
    expect(screen.queryByRole("alert")).toBeNull();
    raise();
    const card = screen.getByRole("alert");
    expect(card.textContent).toContain("Notifications are off for TerminalX");
    expect(card.textContent).toContain("“Show the diff inside edit approvals” needs your approval, but Linux blocks TerminalX notifications.");
    // The bell-off icon is amber, as screen 17.12 draws it (PRO-400 kept the screen's colour over its table's).
    expect(card.querySelector("[data-notifications-off-icon]")!.getAttribute("class")).toContain("text-warning");
  });

  it("opens the app's own page under System Settings → Notifications on macOS", async () => {
    window.__TERMINALX_PLATFORM__ = "macos";
    render(<NotificationsOffCard />);
    raise();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Open System Settings" })); });
    expect(mocks.openUrl).toHaveBeenCalledWith("x-apple.systempreferences:com.apple.Notifications-Settings.extension?id=com.terminalx.next");
    // Opening System Settings is not an answer: the card stays until they are allowed.
    expect(screen.getByRole("alert")).toBeTruthy();
  });

  it("opens Windows notification settings on Windows and surfaces opener errors", async () => {
    window.__TERMINALX_PLATFORM__ = "windows";
    render(<NotificationsOffCard />);
    raise();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Open notification settings" })); });
    expect(mocks.openUrl).toHaveBeenCalledWith("ms-settings:notifications");

    mocks.openUrl.mockRejectedValueOnce(new Error("blocked"));
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Open notification settings" })); });
    expect(screen.getByRole("status").textContent).toContain("Could not open Windows Settings");
  });

  it("shows desktop guidance instead of a macOS URL button on Linux", () => {
    window.__TERMINALX_PLATFORM__ = "linux";
    render(<NotificationsOffCard />);
    raise();
    expect(screen.queryByRole("button", { name: /Open .*Settings/ })).toBeNull();
    expect(screen.getByRole("alert").textContent).toContain("desktop environment’s Settings → Notifications");
  });

  it("\"Not now\" hides it for the rest of the run", () => {
    render(<NotificationsOffCard />);
    raise();
    fireEvent.click(screen.getByRole("button", { name: "Not now" }));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(notificationsOffHidden()).toBe(true);
    raise("Another session");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("closing it waits for the next session that needs the reader", () => {
    render(<NotificationsOffCard />);
    raise();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(notificationsOffHidden()).toBe(false);
    raise("Another session");
    expect(screen.getByRole("alert").textContent).toContain("“Another session”");
  });

  it("says what notifications are for while the system asks, and leaves the answer to the system", () => {
    window.__TERMINALX_PLATFORM__ = "macos";
    render(<NotificationsOffCard />);
    act(() => showNotificationsOff({ sessionId: "s1", sessionTitle: "Fix login", asking: true }));
    expect(screen.getByRole("status").textContent).toContain("“Fix login” needs you. Allow notifications");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("button", { name: /Settings/ })).toBeNull();
  });

  it("speaks of a session without a title", () => {
    render(<NotificationsOffCard />);
    raise("  ");
    expect(screen.getByRole("alert").textContent).toContain("“A session” needs your approval");
  });
});

describe("NotificationSettingsStatusCard (PRO-607 Settings → Notifications)", () => {
  it("shows real OS denied permission status with a 1-click Open System Notification Settings button", async () => {
    window.__TERMINALX_PLATFORM__ = "macos";
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "notification_os_status") {
        return { permission: "denied", doNotDisturb: false, settingsDeepLinkSupported: true };
      }
      return undefined;
    });

    render(<NotificationSettingsStatusCard />);
    const alert = await screen.findByRole("alert");
    expect(alert.getAttribute("data-notification-settings-status")).toBe("denied");
    expect(alert.textContent).toContain("System notifications are off for TerminalX");

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Open system notification settings" }));
    });
    expect(mocks.openUrl).toHaveBeenCalledWith(
      "x-apple.systempreferences:com.apple.Notifications-Settings.extension?id=com.terminalx.next",
    );
  });

  it("shows Focus / Do Not Disturb status when active", async () => {
    window.__TERMINALX_PLATFORM__ = "macos";
    render(
      <NotificationSettingsStatusCard
        status={{ permission: "granted", doNotDisturb: true, settingsDeepLinkSupported: true }}
      />,
    );
    const status = screen.getByRole("status");
    expect(status.getAttribute("data-notification-dnd")).toBe("true");
    expect(status.textContent).toContain("Focus / Do Not Disturb is active");
  });

  it("invokes Rust open_notification_settings on Linux when deep-link launcher is supported", async () => {
    window.__TERMINALX_PLATFORM__ = "linux";
    mocks.invoke.mockResolvedValue(undefined);
    render(
      <NotificationSettingsStatusCard
        status={{ permission: "denied", doNotDisturb: false, settingsDeepLinkSupported: true }}
      />,
    );
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Open system notification settings" }));
    });
    expect(mocks.invoke).toHaveBeenCalledWith("open_notification_settings");
  });

  it("says what stands in the way, and nothing once notifications are allowed", () => {
    window.__TERMINALX_PLATFORM__ = "macos";
    const { rerender } = render(
      <NotificationSettingsStatusCard
        status={{ permission: "denied", doNotDisturb: false, settingsDeepLinkSupported: true }}
      />,
    );
    expect(screen.getByRole("alert").querySelector("[data-notification-status-pill]")?.textContent).toBe("Blocked");

    rerender(
      <NotificationSettingsStatusCard
        status={{ permission: "ask", doNotDisturb: false, settingsDeepLinkSupported: true }}
      />,
    );
    // Not asked yet is how everybody starts: no pill, only what will happen.
    expect(screen.getByRole("status").querySelector("[data-notification-status-pill]")).toBeNull();
    expect(screen.getByRole("status").textContent).toContain("will ask you once");

    rerender(
      <NotificationSettingsStatusCard
        status={{ permission: "granted", doNotDisturb: true, settingsDeepLinkSupported: true }}
      />,
    );
    expect(screen.getByRole("status").querySelector("[data-notification-status-pill]")?.textContent).toBe("Paused");

    rerender(
      <NotificationSettingsStatusCard
        status={{ permission: "granted", doNotDisturb: false, settingsDeepLinkSupported: true }}
      />,
    );
    // Allowed is what the switch beside it already says.
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
