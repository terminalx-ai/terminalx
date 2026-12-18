import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ComputerPermissionStatus } from "@/lib/api";
import {
  DEFAULT_LIVE_DIVE_MODELS,
  DEFAULT_LIVE_DIVE_SETTINGS,
  DEFAULT_LIVE_DIVE_STATUS,
  DEFAULT_LOCAL_OLLAMA_URL,
  LIVE_DIVE_STATUS_EVENT,
  resetLiveDiveStoreForTests,
  type LiveDiveSettings,
  type LiveDiveStatus,
} from "@/lib/liveDive";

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

import { LiveDivePanel } from "./LiveDivePanel";

const grantedPermissions: ComputerPermissionStatus = {
  platform: "macos",
  helperAppPath: "/Applications/TerminalX.app/Contents/Resources/TerminalX Computer Use Helper.app",
  helperUnavailableReason: null,
  permissions: [
    { id: "accessibility", status: "granted" },
    { id: "screenshots", status: "granted" },
  ],
};

describe("LiveDivePanel", () => {
  let settingsState: LiveDiveSettings;
  let statusState: LiveDiveStatus;
  let permissionState: ComputerPermissionStatus;

  beforeEach(() => {
    resetLiveDiveStoreForTests();
    tauriMocks.listeners.clear();
    tauriMocks.listen.mockReset().mockImplementation(async (eventName: string, handler: (event: { payload: unknown }) => void) => {
      tauriMocks.listeners.set(eventName, handler);
      return () => {
        tauriMocks.listeners.delete(eventName);
      };
    });

    settingsState = { ...DEFAULT_LIVE_DIVE_SETTINGS };
    statusState = { ...DEFAULT_LIVE_DIVE_STATUS };
    permissionState = grantedPermissions;

    tauriMocks.invoke.mockReset().mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === "live_dive_settings") return { ...settingsState };
      if (command === "live_dive_status") return { ...statusState };
      if (command === "live_dive_update_settings") {
        const patch = (args?.patch ?? {}) as Record<string, unknown>;
        settingsState = {
          ...settingsState,
          ...(patch.provider !== undefined ? { provider: patch.provider as LiveDiveSettings["provider"] } : {}),
          ...(patch.model !== undefined ? { model: patch.model as string } : {}),
          ...(patch.endpointUrl !== undefined ? { endpointUrl: patch.endpointUrl as string | null } : {}),
          ...(patch.defaultMode !== undefined ? { defaultMode: patch.defaultMode as LiveDiveSettings["defaultMode"] } : {}),
          ...(patch.defaultScope !== undefined ? { defaultScope: patch.defaultScope as LiveDiveSettings["defaultScope"] } : {}),
          ...(patch.autoShowHudOnAgentUse !== undefined ? { autoShowHudOnAgentUse: Boolean(patch.autoShowHudOnAgentUse) } : {}),
          ...(patch.panicShortcut !== undefined ? { panicShortcut: patch.panicShortcut as string } : {}),
          ...(typeof patch.apiKey === "string" ? { hasApiKey: patch.apiKey.trim().length > 0 } : {}),
        };
        return { ...settingsState };
      }
      if (command === "live_dive_start") {
        const options = (args?.options ?? {}) as Record<string, unknown>;
        statusState = {
          ...statusState,
          running: true,
          state: "watching",
          provider: (options.provider as LiveDiveStatus["provider"]) ?? settingsState.provider,
          mode: (options.mode as LiveDiveStatus["mode"]) ?? settingsState.defaultMode,
          scope: (options.scope as LiveDiveStatus["scope"]) ?? settingsState.defaultScope,
          hudVisible: options.openHud !== false,
          activeApp: "Safari",
          frameCount: 1,
          lastTranscript: typeof options.initialPrompt === "string" ? options.initialPrompt : statusState.lastTranscript,
          lastError: null,
        };
        return { ...statusState };
      }
      if (command === "live_dive_stop") {
        statusState = {
          ...statusState,
          running: false,
          state: "idle",
          micActive: false,
          hudVisible: false,
        };
        return { ...statusState };
      }
      if (command === "live_dive_send_text") {
        statusState = {
          ...statusState,
          lastTranscript: String(args?.text ?? ""),
          lastError: null,
        };
        return { ...statusState };
      }
      if (command === "live_dive_set_mic") {
        const active = Boolean(args?.active);
        statusState = {
          ...statusState,
          micActive: active,
          state: active ? "listening" : statusState.running ? "watching" : "idle",
        };
        return { ...statusState };
      }
      if (command === "computer_hud_show") return { state: "idle" };
      if (command === "computer_overlay_show") return undefined;
      if (command === "computer_overlay_hide") return undefined;
      if (command === "computer_killswitch_abort") return { aborted: true, paused: false, halted: true, epoch: 2 };
      if (command === "computer_permission_status") return permissionState;
      if (command === "computer_open_permission") {
        return { ...permissionState, openedSettings: true, launchedHelper: true, nextStep: "Grant permission" };
      }
      throw new Error(`unexpected command: ${command}`);
    });
  });

  afterEach(() => {
    cleanup();
    resetLiveDiveStoreForTests();
  });

  it("loads initial settings and status, launches Live Dive, and stops cleanly", async () => {
    render(<LiveDivePanel />);

    await waitFor(() => {
      expect(tauriMocks.invoke).toHaveBeenCalledWith("live_dive_settings");
      expect(tauriMocks.invoke).toHaveBeenCalledWith("live_dive_status");
    });

    expect(screen.getByTestId("live-dive-status-badge").textContent).toContain("Idle");
    expect(screen.getByTestId("live-dive-auto-hud-switch").getAttribute("data-state")).toBe("checked");
    expect(screen.getByTestId("live-dive-panic-shortcut").textContent).toContain("Esc×2");
    expect(screen.queryByTestId("live-dive-emergency-stop-btn")).toBeNull();

    // Launch Live Dive
    fireEvent.click(screen.getByTestId("live-dive-toggle-btn"));
    await waitFor(() =>
      expect(tauriMocks.invoke).toHaveBeenCalledWith("live_dive_start", {
        options: {
          provider: "geminiLive",
          model: DEFAULT_LIVE_DIVE_MODELS.geminiLive,
          mode: "guide",
          scope: "activeWindow",
          openHud: true,
        },
      }),
    );

    expect(screen.getByTestId("live-dive-status-badge").textContent).toContain("Watching");
    expect(screen.getByTestId("live-dive-telemetry").textContent).toContain("Safari");
    expect(screen.getByTestId("live-dive-toggle-btn").textContent).toContain("Stop Live Dive");
    expect(screen.getByTestId("live-dive-emergency-stop-btn")).toBeTruthy();

    // Stop Live Dive
    fireEvent.click(screen.getByTestId("live-dive-toggle-btn"));
    await waitFor(() =>
      expect(tauriMocks.invoke).toHaveBeenCalledWith("live_dive_stop", { reason: "panel_stop" }),
    );
    expect(screen.getByTestId("live-dive-status-badge").textContent).toContain("Idle");
  });

  it("shows HUD only and supports Emergency Stop when HUD is visible", async () => {
    render(<LiveDivePanel />);
    await waitFor(() => expect(tauriMocks.invoke).toHaveBeenCalledWith("live_dive_status"));

    fireEvent.click(screen.getByTestId("live-dive-show-hud-btn"));
    await waitFor(() => {
      expect(tauriMocks.invoke).toHaveBeenCalledWith("computer_hud_show");
      expect(tauriMocks.invoke).toHaveBeenCalledWith("computer_overlay_show");
    });

    const stopBtn = await screen.findByTestId("live-dive-emergency-stop-btn");
    fireEvent.click(stopBtn);
    await waitFor(() => {
      expect(tauriMocks.invoke).toHaveBeenCalledWith("computer_killswitch_abort", {
        reason: "panel_emergency_stop",
      });
      expect(tauriMocks.invoke).toHaveBeenCalledWith("live_dive_stop", {
        reason: "panel_emergency_stop",
      });
      expect(tauriMocks.invoke).toHaveBeenCalledWith("computer_overlay_hide");
    });
  });

  it("sends initial prompt when idle, sends live text when running, and toggles mic", async () => {
    render(<LiveDivePanel />);
    await waitFor(() => expect(tauriMocks.invoke).toHaveBeenCalledWith("live_dive_status"));

    const input = screen.getByTestId("live-dive-prompt-input") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "Show me where Billing is" } });
    fireEvent.click(screen.getByTestId("live-dive-send-btn"));

    await waitFor(() =>
      expect(tauriMocks.invoke).toHaveBeenCalledWith("live_dive_start", {
        options: expect.objectContaining({
          initialPrompt: "Show me where Billing is",
          openHud: true,
        }),
      }),
    );
    expect(input.value).toBe("");

    // Now running: next prompt uses live_dive_send_text
    fireEvent.change(input, { target: { value: "Click Invoices" } });
    fireEvent.click(screen.getByTestId("live-dive-send-btn"));
    await waitFor(() =>
      expect(tauriMocks.invoke).toHaveBeenCalledWith("live_dive_send_text", { text: "Click Invoices" }),
    );
    expect(screen.getByTestId("live-dive-transcript").textContent).toContain("Click Invoices");

    // Toggle microphone on
    fireEvent.click(screen.getByTestId("live-dive-mic-btn"));
    await waitFor(() =>
      expect(tauriMocks.invoke).toHaveBeenCalledWith("live_dive_set_mic", { active: true }),
    );
    expect(screen.getByTestId("live-dive-mic-btn").getAttribute("aria-pressed")).toBe("true");
  });

  it("updates execution mode, capture scope, auto-show HUD, provider, Ollama URL, and API key", async () => {
    render(<LiveDivePanel />);
    await waitFor(() => expect(tauriMocks.invoke).toHaveBeenCalledWith("live_dive_settings"));

    // Change mode to Drive
    fireEvent.click(screen.getByTestId("live-dive-mode-card-drive"));
    await waitFor(() =>
      expect(tauriMocks.invoke).toHaveBeenCalledWith("live_dive_update_settings", {
        patch: { defaultMode: "drive" },
      }),
    );

    // Change scope to Full Display
    fireEvent.click(screen.getByRole("radio", { name: /Full Display/ }));
    await waitFor(() =>
      expect(tauriMocks.invoke).toHaveBeenCalledWith("live_dive_update_settings", {
        patch: { defaultScope: "fullDisplay" },
      }),
    );

    // Toggle auto-show HUD off
    fireEvent.click(screen.getByTestId("live-dive-auto-hud-switch"));
    await waitFor(() =>
      expect(tauriMocks.invoke).toHaveBeenCalledWith("live_dive_update_settings", {
        patch: { autoShowHudOnAgentUse: false },
      }),
    );

    // Switch to Local Ollama (Air-Gapped) -> loopback endpoint input appears, API key disappears
    fireEvent.click(screen.getByTestId("live-dive-provider-localOllama"));
    await waitFor(() =>
      expect(tauriMocks.invoke).toHaveBeenCalledWith("live_dive_update_settings", {
        patch: {
          provider: "localOllama",
          model: DEFAULT_LIVE_DIVE_MODELS.localOllama,
          endpointUrl: DEFAULT_LOCAL_OLLAMA_URL,
        },
      }),
    );
    expect(screen.getByTestId("live-dive-endpoint-input")).toBeTruthy();
    expect(screen.queryByTestId("live-dive-api-key-input")).toBeNull();

    // Switch to OpenAI Realtime and save an API key
    fireEvent.click(screen.getByTestId("live-dive-provider-openaiRealtime"));
    await waitFor(() =>
      expect(tauriMocks.invoke).toHaveBeenCalledWith("live_dive_update_settings", {
        patch: {
          provider: "openaiRealtime",
          model: DEFAULT_LIVE_DIVE_MODELS.openaiRealtime,
        },
      }),
    );
    const keyInput = screen.getByTestId("live-dive-api-key-input") as HTMLInputElement;
    expect(keyInput.type).toBe("password");
    fireEvent.change(keyInput, { target: { value: "sk-live-secret" } });
    fireEvent.click(screen.getByTestId("live-dive-api-key-save"));

    await waitFor(() =>
      expect(tauriMocks.invoke).toHaveBeenCalledWith("live_dive_update_settings", {
        patch: { apiKey: "sk-live-secret" },
      }),
    );
    expect(keyInput.value).toBe("");
    expect(screen.getByTestId("live-dive-api-key-configured").textContent).toContain("Configured");
  });

  it("updates live when live_dive_status events arrive", async () => {
    render(<LiveDivePanel />);
    await waitFor(() => expect(tauriMocks.listeners.has(LIVE_DIVE_STATUS_EVENT)).toBe(true));

    const emit = tauriMocks.listeners.get(LIVE_DIVE_STATUS_EVENT)!;
    act(() => {
      emit({
        payload: {
          ...DEFAULT_LIVE_DIVE_STATUS,
          running: true,
          state: "driving",
          activeApp: "Linear",
          frameCount: 14,
          lastTranscript: "Opening issue list",
          hudVisible: true,
        },
      });
    });

    expect(screen.getByTestId("live-dive-status-badge").textContent).toContain("Driving");
    expect(screen.getByTestId("live-dive-telemetry").textContent).toContain("Linear · 14 frames");
    expect(screen.getByTestId("live-dive-transcript").textContent).toContain("Opening issue list");
  });

  it("shows macOS permissions banner when Accessibility or Screen Recording is missing and triggers Grant", async () => {
    permissionState = {
      ...grantedPermissions,
      permissions: [
        { id: "accessibility", status: "granted" },
        { id: "screenshots", status: "not-granted" },
      ],
    };
    render(<LiveDivePanel />);

    const banner = await screen.findByTestId("live-dive-permissions-banner");
    expect(banner.textContent).toContain("Screen Recording");
    fireEvent.click(screen.getByRole("button", { name: "Grant Screen Recording" }));
    await waitFor(() =>
      expect(tauriMocks.invoke).toHaveBeenCalledWith("computer_open_permission", { id: "screenshots" }),
    );
  });

  it("surfaces backend errors clearly in an alert banner", async () => {
    const base = tauriMocks.invoke.getMockImplementation()!;
    tauriMocks.invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === "live_dive_start") {
        throw new Error("Missing API key for Gemini Live");
      }
      return base(command, args);
    });

    render(<LiveDivePanel />);
    await waitFor(() => expect(tauriMocks.invoke).toHaveBeenCalledWith("live_dive_status"));

    fireEvent.click(screen.getByTestId("live-dive-toggle-btn"));
    const alert = await screen.findByTestId("live-dive-error");
    expect(alert.textContent).toContain("Missing API key for Gemini Live");
  });
});
