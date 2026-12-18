import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const tauriMocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn(),
  listeners: new Map<string, (event: { payload: unknown }) => void>(),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: tauriMocks.invoke,
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: tauriMocks.listen,
}));

import {
  COMPUTER_HUD_STATUS_EVENT,
  DEFAULT_HUD_STATUS,
  DiveBarHud,
  type HudStatusPayload,
  isSafeCropDataUrl,
} from "./DiveBarHud";

beforeEach(() => {
  vi.clearAllMocks();
  tauriMocks.listeners.clear();
  tauriMocks.invoke.mockResolvedValue(undefined);
  tauriMocks.listen.mockImplementation(async (eventName: string, handler: (event: { payload: unknown }) => void) => {
    tauriMocks.listeners.set(eventName, handler);
    return () => {
      tauriMocks.listeners.delete(eventName);
    };
  });
  document.documentElement.removeAttribute("data-reduce-transparency");
});

afterEach(cleanup);

describe("DiveBarHud", () => {
  it("renders live state badge, mode selector, scope toggle, and Stop button", () => {
    const status: HudStatusPayload = {
      ...DEFAULT_HUD_STATUS,
      state: "driving",
      mode: "drive",
      scope: "activeWindow",
      activeApp: "Safari",
      captureExcluded: true,
    };

    render(<DiveBarHud initialStatus={status} />);

    expect(screen.getByTestId("hud-state-badge").textContent).toContain("Driving");
    expect(screen.getByTestId("hud-active-app").textContent).toBe("Safari");
    expect(screen.getByTestId("hud-capture-excluded")).toBeTruthy();
    expect(screen.getByTestId("hud-mode-drive").getAttribute("aria-checked")).toBe("true");
    expect(screen.getByTestId("hud-scope-toggle").textContent).toContain("Window");
    expect(screen.getByTestId("hud-stop-button").textContent).toContain("Esc×2");
  });

  it("invokes privileged Tauri commands for mode switch, scope toggle, mic toggle, command submit, and stop", async () => {
    render(<DiveBarHud initialStatus={DEFAULT_HUD_STATUS} />);

    fireEvent.click(screen.getByTestId("hud-mode-drive"));
    await act(async () => {});
    expect(tauriMocks.invoke).toHaveBeenCalledWith("computer_hud_set_mode", { mode: "drive" });

    fireEvent.click(screen.getByTestId("hud-scope-toggle"));
    await act(async () => {});
    expect(tauriMocks.invoke).toHaveBeenCalledWith("computer_hud_set_scope", { scope: "fullDisplay" });

    fireEvent.click(screen.getByTestId("hud-mic-toggle"));
    await act(async () => {});
    expect(tauriMocks.invoke).toHaveBeenCalledWith("computer_hud_toggle_voice", { active: true });

    fireEvent.click(screen.getByTestId("hud-composer-toggle"));
    await act(async () => {});
    expect(tauriMocks.invoke).toHaveBeenCalledWith("computer_hud_set_expanded", { expanded: true });

    fireEvent.change(screen.getByTestId("hud-command-input"), { target: { value: "Show me Settings" } });
    fireEvent.submit(screen.getByTestId("hud-command-form"));
    await act(async () => {});
    expect(tauriMocks.invoke).toHaveBeenCalledWith("computer_hud_submit_command", { text: "Show me Settings" });

    fireEvent.click(screen.getByTestId("hud-stop-button"));
    await act(async () => {});
    expect(tauriMocks.invoke).toHaveBeenCalledWith("computer_hud_stop", { reason: "hud_stop_button" });
  });

  it("renders expanded Confirm Pill with screenshot crop and resolves Approve Once / Deny via privileged command", async () => {
    const confirmStatus: HudStatusPayload = {
      ...DEFAULT_HUD_STATUS,
      state: "awaiting_confirm",
      mode: "drive",
      pendingConfirmation: {
        confirmId: "cfm-42",
        summary: "Click Delete Repository",
        riskReason: "Irreversible destructive action",
        cropDataUrl: "data:image/png;base64,iVBORw0KGgo=",
        actionLabel: "click",
        targetApp: "Safari",
      },
    };

    render(<DiveBarHud initialStatus={confirmStatus} />);

    expect(screen.getByTestId("hud-confirm-pill").getAttribute("data-confirm-id")).toBe("cfm-42");
    expect(screen.getByTestId("hud-confirm-summary").textContent).toBe("Click Delete Repository");
    expect(screen.getByTestId("hud-confirm-reason").textContent).toBe("Irreversible destructive action");
    expect(screen.getByTestId("hud-confirm-crop").getAttribute("src")).toBe("data:image/png;base64,iVBORw0KGgo=");

    fireEvent.click(screen.getByTestId("hud-confirm-approve"));
    await act(async () => {});
    expect(tauriMocks.invoke).toHaveBeenCalledWith("computer_hud_resolve_confirm", {
      confirmId: "cfm-42",
      approved: true,
    });
    expect(screen.queryByTestId("hud-confirm-pill")).toBeNull();
  });

  it("handles Deny, rejects unsafe crop URLs, updates via Tauri status events, and triggers double-Esc stop", async () => {
    expect(isSafeCropDataUrl("data:image/png;base64,AAAA")).toBe(true);
    expect(isSafeCropDataUrl("javascript:alert(1)")).toBe(false);
    expect(isSafeCropDataUrl("https://evil.example/img.png")).toBe(false);

    render(<DiveBarHud />);
    await act(async () => {});

    const handler = tauriMocks.listeners.get(COMPUTER_HUD_STATUS_EVENT);
    expect(handler).toBeDefined();

    act(() => {
      handler?.({
        payload: {
          ...DEFAULT_HUD_STATUS,
          state: "awaiting_confirm",
          pendingConfirmation: {
            confirmId: "cfm-99",
            summary: "Send Wire Transfer",
            riskReason: "Financial transaction",
            cropDataUrl: "javascript:alert(1)",
          },
        },
      });
    });

    expect(screen.getByTestId("hud-confirm-pill")).toBeTruthy();
    expect(screen.queryByTestId("hud-confirm-crop")).toBeNull();

    fireEvent.click(screen.getByTestId("hud-confirm-deny"));
    await act(async () => {});
    expect(tauriMocks.invoke).toHaveBeenCalledWith("computer_hud_resolve_confirm", {
      confirmId: "cfm-99",
      approved: false,
    });

    // Double-tap Escape triggers emergency stop.
    fireEvent.keyDown(window, { key: "Escape" });
    fireEvent.keyDown(window, { key: "Escape" });
    await act(async () => {});
    expect(tauriMocks.invoke).toHaveBeenCalledWith("computer_hud_stop", { reason: "hud_double_escape" });
  });

  it("renders paused_takeover state badge and disables glass blur under reduce transparency", () => {
    document.documentElement.setAttribute("data-reduce-transparency", "");
    render(
      <DiveBarHud
        initialStatus={{
          ...DEFAULT_HUD_STATUS,
          state: "paused_takeover",
          mode: "drive",
        }}
      />,
    );

    expect(screen.getByTestId("dive-bar-hud").getAttribute("data-reduce-transparency")).toBe("true");
    expect(screen.getByTestId("hud-state-badge").textContent).toContain("Paused · Takeover");
  });
});
