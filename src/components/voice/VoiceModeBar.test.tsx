import "@testing-library/dom";
import { cleanup, fireEvent, render as baseRender, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("@/icons", () =>
  new Proxy(
    {},
    {
      has: () => true,
      get: (_, prop) =>
        prop === "then" || typeof prop === "symbol"
          ? undefined
          : prop === "__esModule"
            ? true
            : (props: Record<string, unknown>) => <svg {...props} />,
    },
  ),
);
import { createInitialVoiceModeState } from "@/lib/voiceMode";
import { VoiceModeBar } from "./VoiceModeBar";
import { TooltipProvider } from "@/components/ui/tooltip";

const render = (ui: Parameters<typeof baseRender>[0], options?: Parameters<typeof baseRender>[1]) => baseRender(ui, { wrapper: TooltipProvider, ...options });

afterEach(cleanup);

describe("VoiceModeBar", () => {
  it("renders live state, engine badge, and disables interrupt when idle", () => {
    const state = createInitialVoiceModeState({
      engine: "os-speech",
    });

    render(
      <VoiceModeBar
        state={state}
        onToggleActive={vi.fn()}
        onToggleMute={vi.fn()}
        onInterrupt={vi.fn()}
      />,
    );

    expect(screen.getByRole("region", { name: "Full-duplex voice mode" })).toBeTruthy();
    expect(screen.getByTestId("voice-state-badge").textContent).toContain("Idle");
    expect(screen.getByTestId("voice-engine-badge").textContent).toContain("OS speech");
    expect(
      (screen.getByRole("button", { name: "Interrupt agent speech" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(
      (screen.getByRole("button", { name: "Mute microphone" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it("shows Local ONNX badge, enables barge-in interrupt while speaking, and wires mic/mute toggles", () => {
    const onToggleActive = vi.fn();
    const onToggleMute = vi.fn();
    const onInterrupt = vi.fn();
    const onChangeInputMode = vi.fn();

    const state = createInitialVoiceModeState({
      enabled: true,
      phase: "speaking",
      engine: "local-onnx",
      lastSpokenText: "All tests passed in voice_duplex.rs.",
      inputLevel: 0.45,
      modelReadiness: {
        localOnnxReady: true,
        vadReady: true,
        sttReady: true,
        activeVadModelId: "silero-vad-v5",
        activeSttModelId: "parakeet-tdt-0.6b-v2-int8",
      },
    });

    render(
      <VoiceModeBar
        state={state}
        onToggleActive={onToggleActive}
        onToggleMute={onToggleMute}
        onInterrupt={onInterrupt}
        onChangeInputMode={onChangeInputMode}
      />,
    );

    expect(screen.getByTestId("voice-state-badge").textContent).toContain("Speaking");
    expect(screen.getByTestId("voice-engine-badge").textContent).toContain("Local ONNX");
    expect(screen.getByTestId("voice-live-subtitle").textContent).toContain(
      "All tests passed in voice_duplex.rs.",
    );

    const interruptBtn = screen.getByRole("button", { name: "Interrupt agent speech" });
    expect((interruptBtn as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(interruptBtn);
    expect(onInterrupt).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Mute microphone" }));
    expect(onToggleMute).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Stop voice mode" }));
    expect(onToggleActive).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Switch to push-to-talk mode" }));
    expect(onChangeInputMode).toHaveBeenCalledWith("push-to-talk");
  });

  it("supports accessible Hold to Talk controls in push-to-talk mode", () => {
    const onPushToTalkDown = vi.fn();
    const onPushToTalkUp = vi.fn();
    const state = createInitialVoiceModeState({
      enabled: true,
      phase: "listening",
      inputMode: "push-to-talk",
      isPushToTalkPressed: false,
    });

    render(
      <VoiceModeBar
        state={state}
        onToggleActive={vi.fn()}
        onToggleMute={vi.fn()}
        onInterrupt={vi.fn()}
        onPushToTalkDown={onPushToTalkDown}
        onPushToTalkUp={onPushToTalkUp}
      />,
    );

    const pttBtn = screen.getByRole("button", { name: "Hold to talk" });
    fireEvent.pointerDown(pttBtn);
    fireEvent.pointerUp(pttBtn);
    expect(onPushToTalkDown).toHaveBeenCalledTimes(1);
    expect(onPushToTalkUp).toHaveBeenCalledTimes(1);

    // Keyboard auto-repeat while holding Space/Enter must not re-fire onPushToTalkDown.
    onPushToTalkDown.mockClear();
    onPushToTalkUp.mockClear();
    fireEvent.keyDown(pttBtn, { key: " ", repeat: false });
    fireEvent.keyDown(pttBtn, { key: " ", repeat: true });
    fireEvent.keyDown(pttBtn, { key: " ", repeat: true });
    fireEvent.keyUp(pttBtn, { key: " " });
    expect(onPushToTalkDown).toHaveBeenCalledTimes(1);
    expect(onPushToTalkUp).toHaveBeenCalledTimes(1);
  });

  it("renders a dismiss control only when onClose is provided", () => {
    const onClose = vi.fn();
    const state = createInitialVoiceModeState();
    const { rerender } = render(
      <VoiceModeBar
        state={state}
        onToggleActive={vi.fn()}
        onToggleMute={vi.fn()}
        onInterrupt={vi.fn()}
      />,
    );

    expect(screen.queryByTestId("voice-mode-close")).toBeNull();

    rerender(
      <VoiceModeBar
        state={state}
        onToggleActive={vi.fn()}
        onToggleMute={vi.fn()}
        onInterrupt={vi.fn()}
        onClose={onClose}
      />,
    );

    fireEvent.click(screen.getByTestId("voice-mode-close"));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("shows Setup ONNX when local models are missing and Refresh when Local ONNX is ready", () => {
    const onSetupModels = vi.fn();
    const onRefreshModels = vi.fn();

    const { rerender } = render(
      <VoiceModeBar
        state={createInitialVoiceModeState({
          engine: "os-speech",
          modelReadiness: {
            localOnnxReady: false,
            vadReady: false,
            sttReady: false,
            modelsRoot: "/tmp/voice-models",
          },
        })}
        setupNote="Models folder ready — using OS speech fallback"
        onToggleActive={vi.fn()}
        onToggleMute={vi.fn()}
        onInterrupt={vi.fn()}
        onSetupModels={onSetupModels}
        onRefreshModels={onRefreshModels}
      />,
    );

    const setupBtn = screen.getByTestId("voice-setup-models");
    fireEvent.click(setupBtn);
    expect(onSetupModels).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("voice-refresh-models")).toBeNull();
    expect(screen.getByTestId("voice-live-subtitle").textContent).toContain(
      "OS speech fallback",
    );
    const badge = screen.getByTestId("voice-engine-badge");
    expect(badge.textContent).toContain("OS speech");
    expect(badge.getAttribute("title")).toContain("local ONNX models not installed");

    rerender(
      <VoiceModeBar
        state={createInitialVoiceModeState({
          engine: "local-onnx",
          modelReadiness: {
            localOnnxReady: true,
            vadReady: true,
            sttReady: true,
            runnerAvailable: true,
            activeVadModelId: "silero-vad-v5",
            activeSttModelId: "parakeet-tdt-0.6b-v2-int8",
          },
        })}
        onToggleActive={vi.fn()}
        onToggleMute={vi.fn()}
        onInterrupt={vi.fn()}
        onSetupModels={onSetupModels}
        onRefreshModels={onRefreshModels}
      />,
    );

    expect(screen.queryByTestId("voice-setup-models")).toBeNull();
    fireEvent.click(screen.getByTestId("voice-refresh-models"));
    expect(onRefreshModels).toHaveBeenCalledTimes(1);
  });
});
