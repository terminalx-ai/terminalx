import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  applyMobilePushSettings,
  DEFAULT_MOBILE_PUSH_SETTINGS,
  type MobilePushSettings,
} from "@/lib/mobilePushNotifications";
import { applyDesktopNotifications } from "@/lib/desktopNotifications";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn(async (..._args: unknown[]) => () => {}),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => mocks.invoke(...args),
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: (...args: unknown[]) => mocks.listen(...args),
}));

vi.mock("@/components/ui/NotificationsOffCard", () => ({
  NotificationSettingsStatusCard: () => null,
}));

vi.mock("./GeneralBehaviorSettings", () => ({
  CompletionSoundControl: ({ disabled }: { disabled?: boolean }) => <button type="button" data-testid="completion-sound-control" disabled={disabled} />,
}));

import { setPrefs } from "@/lib/prefs";
import { NotificationsSettingsTab } from "./NotificationsSettingsTab";

describe("NotificationsSettingsTab mobile push settings", () => {
  beforeEach(() => {
    mocks.invoke.mockReset();
    applyDesktopNotifications(true);
    applyMobilePushSettings(DEFAULT_MOBILE_PUSH_SETTINGS);
    mocks.invoke.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "get_notifications_enabled") return true;
      if (cmd === "get_mobile_push_settings") return { ...DEFAULT_MOBILE_PUSH_SETTINGS };
      if (cmd === "set_mobile_push_settings") return args?.mobilePush as MobilePushSettings;
      return true;
    });
  });

  afterEach(() => {
    cleanup();
  });

  it("loads and persists per-kind and master mobile push toggles", async () => {
    render(<NotificationsSettingsTab />);

    await waitFor(() =>
      expect(mocks.invoke).toHaveBeenCalledWith("get_mobile_push_settings"),
    );

    const masterSwitch = screen.getByRole("switch", {
      name: "Notifications on your phone",
    });
    const finishedSwitch = screen.getByRole("switch", {
      name: "On your phone: An agent finishes its turn",
    });
    const usageLimitSwitch = screen.getByRole("switch", {
      name: "On your phone: An agent reaches its usage limit",
    });

    expect(masterSwitch.getAttribute("aria-checked")).toBe("true");
    expect(finishedSwitch.getAttribute("aria-checked")).toBe("true");
    expect(usageLimitSwitch.getAttribute("aria-checked")).toBe("false");
    // A Settings link or search result lands on the kind's own row.
    expect(finishedSwitch.closest("[data-setting-id]")?.getAttribute("data-setting-id")).toBe("notifications.mobilePush.finished");

    // Disable noisy "finished" push notifications from this Mac
    fireEvent.click(finishedSwitch);
    await waitFor(() =>
      expect(mocks.invoke).toHaveBeenCalledWith("set_mobile_push_settings", {
        mobilePush: { ...DEFAULT_MOBILE_PUSH_SETTINGS, finished: false },
      }),
    );
    expect(finishedSwitch.getAttribute("aria-checked")).toBe("false");

    // Disable master switch: per-kind controls become disabled
    fireEvent.click(masterSwitch);
    await waitFor(() =>
      expect(mocks.invoke).toHaveBeenCalledWith("set_mobile_push_settings", {
        mobilePush: { ...DEFAULT_MOBILE_PUSH_SETTINGS, enabled: false, finished: false },
      }),
    );
    expect(masterSwitch.getAttribute("aria-checked")).toBe("false");
    expect(finishedSwitch).toHaveProperty("disabled", true);
  });

  it("switches off which sound while Sounds are off", () => {
    setPrefs({ sounds: false });
    try {
      render(<NotificationsSettingsTab />);
      expect(screen.getByTestId("completion-sound-control")).toHaveProperty("disabled", true);
    } finally { setPrefs({ sounds: true }); }
  });
});
