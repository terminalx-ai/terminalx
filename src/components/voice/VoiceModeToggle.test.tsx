import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import type {
  CapturedVoiceUtterance,
  DesktopMicCaptureOptions,
  DesktopVoiceCapture,
} from "@/lib/voiceCapture";
import {
  useVoiceModeSession,
  VoiceModeToggleButton,
  VoiceModeTray,
} from "./VoiceModeToggle";
import type { Turn } from "@/lib/transcript";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: mocks.invoke,
}));

class FakeSpeechRecognition {
  static lastInstance: FakeSpeechRecognition | null = null;
  continuous = false;
  interimResults = false;
  lang = "";
  onresult: ((event: unknown) => void) | null = null;
  onspeechstart: (() => void) | null = null;
  onsoundstart: (() => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onend: (() => void) | null = null;
  started = false;
  aborted = false;

  constructor() {
    FakeSpeechRecognition.lastInstance = this;
  }

  start() {
    this.started = true;
  }

  stop() {
    this.started = false;
  }

  abort() {
    this.aborted = true;
    this.started = false;
  }
}

class FakeSpeechSynthesisUtterance {
  text: string;
  onend: (() => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(text: string) {
    this.text = text;
  }
}

class FakeDesktopMicCapture implements DesktopVoiceCapture {
  static lastInstance: FakeDesktopMicCapture | null = null;
  static startError: Error | null = null;

  readonly options: DesktopMicCaptureOptions;
  active = false;
  stopped = false;
  inputMode: "hands-free" | "push-to-talk";
  pushToTalkActive: boolean;
  agentSpeaking: boolean;
  muted: boolean;
  flushCalls = 0;
  pendingPttUtterance: CapturedVoiceUtterance | null = null;

  constructor(options: DesktopMicCaptureOptions) {
    this.options = options;
    this.inputMode = options.inputMode ?? "hands-free";
    this.pushToTalkActive = options.pushToTalkActive ?? false;
    this.agentSpeaking = options.agentSpeaking ?? false;
    this.muted = options.muted ?? false;
    FakeDesktopMicCapture.lastInstance = this;
  }

  async start(): Promise<void> {
    if (FakeDesktopMicCapture.startError) {
      throw FakeDesktopMicCapture.startError;
    }
    this.active = true;
    this.stopped = false;
  }

  stop(): void {
    this.active = false;
    this.stopped = true;
  }

  flush(): CapturedVoiceUtterance | null {
    this.flushCalls += 1;
    const next = this.pendingPttUtterance;
    this.pendingPttUtterance = null;
    if (next) {
      this.options.onUtterance?.(next);
    }
    return next;
  }

  setInputMode(mode: "hands-free" | "push-to-talk"): void {
    this.inputMode = mode;
  }

  setPushToTalkActive(active: boolean): void {
    this.pushToTalkActive = active;
  }

  setAgentSpeaking(speaking: boolean): void {
    this.agentSpeaking = speaking;
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
  }

  isActive(): boolean {
    return this.active;
  }

  emitLevel(level: number): void {
    this.options.onLevel?.(level);
  }

  emitSpeechOnset(bargeIn = false): void {
    this.options.onSpeechOnset?.(bargeIn);
  }

  emitUtterance(utterance: CapturedVoiceUtterance): void {
    this.options.onUtterance?.(utterance);
  }
}

function VoiceHarness({
  turns,
  onSubmitTranscript,
  createMicCapture = (opts) => new FakeDesktopMicCapture(opts),
}: {
  turns?: Turn[];
  onSubmitTranscript?: (text: string) => void;
  createMicCapture?: (opts: DesktopMicCaptureOptions) => DesktopVoiceCapture;
}) {
  const session = useVoiceModeSession({ turns, onSubmitTranscript, createMicCapture });
  return (
    <TooltipProvider>
      <div>
        <VoiceModeToggleButton session={session} />
        <VoiceModeTray session={session} />
        <button
          type="button"
          onClick={() => void session.speakAgentReply("Deploy complete. ```ts\nconst x = 1;\n```")}
        >
          Speak Reply
        </button>
        <button
          type="button"
          onClick={() => void session.transcribePcmChunk("AAAA", 16000)}
        >
          Send PCM
        </button>
      </div>
    </TooltipProvider>
  );
}

describe("PRO-617 VoiceModeToggle & VoiceModeBar wiring", () => {
  const synthCancel = vi.fn();
  const synthSpeak = vi.fn();

  beforeEach(() => {
    mocks.invoke.mockReset();
    synthCancel.mockReset();
    synthSpeak.mockReset();
    FakeSpeechRecognition.lastInstance = null;
    FakeDesktopMicCapture.lastInstance = null;
    FakeDesktopMicCapture.startError = null;

    Object.defineProperty(window, "SpeechRecognition", {
      configurable: true,
      writable: true,
      value: FakeSpeechRecognition,
    });
    Object.defineProperty(window, "SpeechSynthesisUtterance", {
      configurable: true,
      writable: true,
      value: FakeSpeechSynthesisUtterance,
    });
    Object.defineProperty(window, "speechSynthesis", {
      configurable: true,
      writable: true,
      value: {
        cancel: synthCancel,
        speak: synthSpeak,
      },
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("switches to Local ONNX when models & runner are ready, captures mic PCM into transcribe_voice_utterance, and submits transcripts", async () => {
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "voice_model_status") {
        return {
          modelsRoot: "/tmp/models",
          localOnnxReady: true,
          vadReady: true,
          sttReady: true,
          ttsReady: false,
          runnerAvailable: true,
          activeVadModelId: "silero-vad-v5",
          activeSttModelId: "parakeet-tdt-0.6b-v2-int8",
          activeTtsModelId: null,
          models: [],
        };
      }
      if (cmd === "transcribe_voice_utterance") {
        return {
          engine: "local-onnx",
          transcript: "Run the test suite",
          fallbackToBrowser: false,
          fallbackReason: null,
          speechDetected: true,
          bargeInDetected: false,
          rmsLevel: 0.35,
          durationMs: 520,
          activeSttModelId: "parakeet-tdt-0.6b-v2-int8",
        };
      }
      return null;
    });

    const onSubmit = vi.fn();
    render(<VoiceHarness onSubmitTranscript={onSubmit} />);

    // Tray is hidden until toggled on.
    expect(screen.queryByRole("region", { name: "Voice mode" })).toBeNull();

    await act(async () => {
      fireEvent.click(screen.getByTestId("composer-voice-mode-toggle"));
    });

    expect(screen.getByRole("region", { name: "Voice mode" })).toBeTruthy();
    expect(screen.getByTestId("voice-state-badge").textContent).toContain("Listening");

    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith("voice_model_status", { modelsDir: null });
      expect(screen.getByTestId("voice-engine-badge").textContent).toContain("On this computer");
    });

    // Browser SpeechRecognition stopped once Local ONNX mic capture took over.
    expect(FakeDesktopMicCapture.lastInstance?.active).toBe(true);
    expect(FakeSpeechRecognition.lastInstance?.started).toBe(false);
    expect(screen.getByTestId("voice-refresh-models")).toBeTruthy();
    expect(screen.queryByTestId("voice-setup-models")).toBeNull();

    // Desktop mic capture emits a finalized 16 kHz PCM utterance -> invokes transcribe_voice_utterance.
    await act(async () => {
      FakeDesktopMicCapture.lastInstance?.emitLevel(0.4);
      FakeDesktopMicCapture.lastInstance?.emitUtterance({
        pcm16: new Int16Array([1000, -1000]),
        audioBase64: "6AP4/w==",
        sampleRateHz: 16_000,
        durationMs: 520,
        rmsLevel: 0.35,
        agentSpeaking: false,
      });
    });

    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith("transcribe_voice_utterance", {
        audioBase64: "6AP4/w==",
        sampleRateHz: 16_000,
        agentSpeaking: false,
        modelsDir: null,
      });
      expect(onSubmit).toHaveBeenCalledWith("Run the test suite");
      expect(screen.getByTestId("voice-state-badge").textContent).toContain("Processing");
    });
  });

  it("flushes push-to-talk local PCM capture into transcribe_voice_utterance on release", async () => {
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "voice_model_status") {
        return {
          modelsRoot: "/tmp/models",
          localOnnxReady: true,
          vadReady: true,
          sttReady: true,
          ttsReady: false,
          runnerAvailable: true,
          activeVadModelId: "silero-vad-v5",
          activeSttModelId: "parakeet-tdt-0.6b-v2-int8",
          activeTtsModelId: null,
          models: [],
        };
      }
      if (cmd === "transcribe_voice_utterance") {
        return {
          engine: "local-onnx",
          transcript: "Deploy staging build",
          fallbackToBrowser: false,
          fallbackReason: null,
          speechDetected: true,
          bargeInDetected: false,
          rmsLevel: 0.3,
          durationMs: 400,
          activeSttModelId: "parakeet-tdt-0.6b-v2-int8",
        };
      }
      return null;
    });

    const onSubmit = vi.fn();
    render(<VoiceHarness onSubmitTranscript={onSubmit} />);

    await act(async () => {
      fireEvent.click(screen.getByTestId("composer-voice-mode-toggle"));
    });

    await waitFor(() => {
      expect(screen.getByTestId("voice-engine-badge").textContent).toContain("On this computer");
    });

    // Switch to push-to-talk mode.
    fireEvent.click(screen.getByRole("button", { name: "Switch to push-to-talk mode" }));
    expect(FakeDesktopMicCapture.lastInstance?.inputMode).toBe("push-to-talk");

    const pttBtn = screen.getByRole("button", { name: "Hold to talk" });
    await act(async () => {
      fireEvent.pointerDown(pttBtn);
    });
    expect(FakeDesktopMicCapture.lastInstance?.pushToTalkActive).toBe(true);

    FakeDesktopMicCapture.lastInstance!.pendingPttUtterance = {
      pcm16: new Int16Array([2000, -2000]),
      audioBase64: "0Afw/w==",
      sampleRateHz: 16_000,
      durationMs: 400,
      rmsLevel: 0.3,
      agentSpeaking: false,
    };

    await act(async () => {
      fireEvent.pointerUp(pttBtn);
    });

    await waitFor(() => {
      expect(FakeDesktopMicCapture.lastInstance?.flushCalls).toBe(1);
      expect(mocks.invoke).toHaveBeenCalledWith("transcribe_voice_utterance", {
        audioBase64: "0Afw/w==",
        sampleRateHz: 16_000,
        agentSpeaking: false,
        modelsDir: null,
      });
      expect(onSubmit).toHaveBeenCalledWith("Deploy staging build");
    });
  });

  it("formats agent speech via format_voice_speak_output and cancels TTS on barge-in", async () => {
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "voice_model_status") {
        return {
          modelsRoot: "/tmp/models",
          localOnnxReady: false,
          vadReady: false,
          sttReady: false,
          ttsReady: false,
          runnerAvailable: false,
          activeVadModelId: null,
          activeSttModelId: null,
          activeTtsModelId: null,
          models: [],
        };
      }
      if (cmd === "format_voice_speak_output") {
        return {
          spokenText: "Deploy complete. Code snippet omitted.",
          chunks: ["Deploy complete.", "Code snippet omitted."],
          omittedCodeBlocks: 1,
          replacedUrls: 0,
          replacedPaths: 0,
          truncated: false,
        };
      }
      return null;
    });

    render(<VoiceHarness />);

    await act(async () => {
      fireEvent.click(screen.getByTestId("composer-voice-mode-toggle"));
    });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Speak Reply" }));
    });

    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith("format_voice_speak_output", {
        text: "Deploy complete. ```ts\nconst x = 1;\n```",
        maxChunkChars: null,
        maxTotalChars: null,
      });
      expect(synthSpeak).toHaveBeenCalledTimes(1);
    });

    expect(screen.getByTestId("voice-state-badge").textContent).toContain("Speaking");

    // Speech onset during playback triggers instant full-duplex barge-in.
    await act(async () => {
      FakeSpeechRecognition.lastInstance?.onspeechstart?.();
    });

    expect(synthCancel).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("voice-state-badge").textContent).toContain("Interrupted");
  });

  it("prepares local ONNX models folder via Setup ONNX when missing and falls back cleanly to OS speech", async () => {
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "voice_model_status") {
        return {
          modelsRoot: "/tmp/local-speech",
          localOnnxReady: false,
          vadReady: false,
          sttReady: false,
          ttsReady: false,
          runnerAvailable: false,
          activeVadModelId: null,
          activeSttModelId: null,
          activeTtsModelId: null,
          models: [],
        };
      }
      if (cmd === "prepare_voice_models_directory") {
        return {
          modelsRoot: "/tmp/local-speech",
          createdDirs: ["/tmp/local-speech/silero-vad-v5"],
          manifestPath: "/tmp/local-speech/manifest.json",
          readiness: {
            modelsRoot: "/tmp/local-speech",
            localOnnxReady: false,
            vadReady: false,
            sttReady: false,
            ttsReady: false,
            runnerAvailable: false,
            activeVadModelId: null,
            activeSttModelId: null,
            activeTtsModelId: null,
            models: [],
          },
        };
      }
      if (cmd === "transcribe_voice_utterance") {
        return {
          engine: "os-speech",
          transcript: null,
          fallbackToBrowser: true,
          fallbackReason:
            "Local ONNX STT models are not installed in /tmp/local-speech; using browser speech recognition fallback.",
          speechDetected: true,
          bargeInDetected: false,
          rmsLevel: 0.42,
          durationMs: 650,
          activeSttModelId: null,
        };
      }
      return null;
    });

    const onSubmit = vi.fn();
    render(<VoiceHarness onSubmitTranscript={onSubmit} />);

    await act(async () => {
      fireEvent.click(screen.getByTestId("composer-voice-mode-toggle"));
    });

    // OS speech is active because local models are not installed.
    expect(FakeSpeechRecognition.lastInstance?.started).toBe(true);
    expect(FakeDesktopMicCapture.lastInstance).toBeNull();
    expect(screen.getByTestId("voice-engine-badge").textContent).toContain("System speech");

    // Click Setup ONNX to prepare the local models directory and see honest fallback status.
    const setupBtn = await screen.findByTestId("voice-setup-models");
    await act(async () => {
      fireEvent.click(setupBtn);
    });

    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith("prepare_voice_models_directory", {
        modelsDir: null,
      });
      expect(screen.getByTestId("voice-live-subtitle").textContent).toContain(
        "The system’s speech is used until then",
      );
    });

    // When transcribe_voice_utterance returns fallbackToBrowser=true, OS speech remains active.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Send PCM" }));
    });

    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith("transcribe_voice_utterance", {
        audioBase64: "AAAA",
        sampleRateHz: 16000,
        agentSpeaking: false,
        modelsDir: null,
      });
      expect(screen.getByTestId("voice-engine-badge").textContent).toContain("System speech");
      expect(FakeSpeechRecognition.lastInstance?.started).toBe(true);
    });
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("falls back cleanly to OS speech when desktop microphone capture fails to open", async () => {
    FakeDesktopMicCapture.startError = new Error("Permission denied");

    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "voice_model_status") {
        return {
          modelsRoot: "/tmp/models",
          localOnnxReady: true,
          vadReady: true,
          sttReady: true,
          ttsReady: false,
          runnerAvailable: true,
          activeVadModelId: "silero-vad-v5",
          activeSttModelId: "parakeet-tdt-0.6b-v2-int8",
          activeTtsModelId: null,
          models: [],
        };
      }
      return null;
    });

    render(<VoiceHarness />);

    await act(async () => {
      fireEvent.click(screen.getByTestId("composer-voice-mode-toggle"));
    });

    await waitFor(() => {
      expect(screen.getByTestId("voice-engine-badge").textContent).toContain("System speech");
      expect(screen.getByTestId("voice-live-subtitle").textContent).toContain("Permission denied");
      expect(FakeSpeechRecognition.lastInstance?.started).toBe(true);
    });
  });

  it("cancels TTS on desktop mic speech onset (local ONNX barge-in) and supports Refresh models", async () => {
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "voice_model_status") {
        return {
          modelsRoot: "/tmp/models",
          localOnnxReady: true,
          vadReady: true,
          sttReady: true,
          ttsReady: false,
          runnerAvailable: true,
          activeVadModelId: "silero-vad-v5",
          activeSttModelId: "parakeet-tdt-0.6b-v2-int8",
          activeTtsModelId: null,
          models: [],
        };
      }
      if (cmd === "format_voice_speak_output") {
        return {
          spokenText: "Running local checks now.",
          chunks: ["Running local checks now."],
          omittedCodeBlocks: 0,
          replacedUrls: 0,
          replacedPaths: 0,
          truncated: false,
        };
      }
      return null;
    });

    render(<VoiceHarness />);

    await act(async () => {
      fireEvent.click(screen.getByTestId("composer-voice-mode-toggle"));
    });

    await waitFor(() => {
      expect(screen.getByTestId("voice-engine-badge").textContent).toContain("On this computer");
    });

    // Click Refresh to re-verify local ONNX model status.
    const refreshBtn = screen.getByTestId("voice-refresh-models");
    await act(async () => {
      fireEvent.click(refreshBtn);
    });
    await waitFor(() => {
      const statusCalls = mocks.invoke.mock.calls.filter(([cmd]) => cmd === "voice_model_status");
      expect(statusCalls.length).toBeGreaterThanOrEqual(2);
    });

    // Agent speaks -> mic capture receives agentSpeaking=true.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Speak Reply" }));
    });
    await waitFor(() => {
      expect(screen.getByTestId("voice-state-badge").textContent).toContain("Speaking");
      expect(FakeDesktopMicCapture.lastInstance?.agentSpeaking).toBe(true);
    });

    // Desktop mic detects user speech onset -> immediate TTS barge-in.
    await act(async () => {
      FakeDesktopMicCapture.lastInstance?.emitSpeechOnset(true);
    });
    expect(synthCancel).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("voice-state-badge").textContent).toContain("Interrupted");
  });

  it("discards stale transcription completions/failures from superseded capture generations and serializes utterances", async () => {
    type DeferredResult = {
      resolve: (value: unknown) => void;
      reject: (err: Error) => void;
    };
    const pendingTranscriptions: DeferredResult[] = [];

    mocks.invoke.mockImplementation((cmd: string) => {
      if (cmd === "voice_model_status") {
        return Promise.resolve({
          modelsRoot: "/tmp/models",
          localOnnxReady: true,
          vadReady: true,
          sttReady: true,
          ttsReady: false,
          runnerAvailable: true,
          activeVadModelId: "silero-vad-v5",
          activeSttModelId: "parakeet-tdt-0.6b-v2-int8",
          activeTtsModelId: null,
          models: [],
        });
      }
      if (cmd === "transcribe_voice_utterance") {
        return new Promise((resolve, reject) => {
          pendingTranscriptions.push({ resolve, reject });
        });
      }
      return Promise.resolve(null);
    });

    const onSubmit = vi.fn();
    render(<VoiceHarness onSubmitTranscript={onSubmit} />);

    // Start session gen 1.
    await act(async () => {
      fireEvent.click(screen.getByTestId("composer-voice-mode-toggle"));
    });
    await waitFor(() => {
      expect(screen.getByTestId("voice-engine-badge").textContent).toContain("On this computer");
    });
    const gen1Capture = FakeDesktopMicCapture.lastInstance!;
    expect(gen1Capture.active).toBe(true);

    // Emit an utterance in gen 1 (in-flight IPC).
    await act(async () => {
      gen1Capture.emitUtterance({
        pcm16: new Int16Array([1000, -1000]),
        audioBase64: "GEN1_FAIL",
        sampleRateHz: 16_000,
        durationMs: 300,
        rmsLevel: 0.3,
        agentSpeaking: false,
      });
    });
    await waitFor(() => {
      expect(pendingTranscriptions).toHaveLength(1);
    });

    // Mute and unmute -> starts a fresh gen 2 capture while gen 1's IPC is still pending.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Mute microphone" }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Unmute microphone" }));
    });
    const gen2Capture = FakeDesktopMicCapture.lastInstance!;
    expect(gen2Capture).not.toBe(gen1Capture);
    expect(gen2Capture.active).toBe(true);

    // Stale gen 1 failure must NOT tear down gen 2 capture or fall back to OS speech.
    await act(async () => {
      pendingTranscriptions[0].reject(new Error("stale runner failure"));
      await Promise.resolve();
    });
    expect(gen2Capture.active).toBe(true);
    expect(gen2Capture.stopped).toBe(false);
    expect(screen.getByTestId("voice-engine-badge").textContent).toContain("On this computer");
    expect(FakeSpeechRecognition.lastInstance?.started).toBe(false);

    // Emit two back-to-back utterances in gen 2 -> must execute strictly in FIFO serial order.
    await act(async () => {
      gen2Capture.emitUtterance({
        pcm16: new Int16Array([1000, -1000]),
        audioBase64: "GEN2_FIRST",
        sampleRateHz: 16_000,
        durationMs: 300,
        rmsLevel: 0.3,
        agentSpeaking: false,
      });
      gen2Capture.emitUtterance({
        pcm16: new Int16Array([1000, -1000]),
        audioBase64: "GEN2_SECOND",
        sampleRateHz: 16_000,
        durationMs: 300,
        rmsLevel: 0.3,
        agentSpeaking: false,
      });
    });

    // Only the first gen 2 utterance is in flight while the second waits in the serial queue.
    await waitFor(() => {
      expect(pendingTranscriptions).toHaveLength(2);
    });
    expect(mocks.invoke).toHaveBeenCalledWith(
      "transcribe_voice_utterance",
      expect.objectContaining({ audioBase64: "GEN2_FIRST" }),
    );
    expect(mocks.invoke).not.toHaveBeenCalledWith(
      "transcribe_voice_utterance",
      expect.objectContaining({ audioBase64: "GEN2_SECOND" }),
    );

    // Resolve first gen 2 utterance -> submits first transcript, then starts second utterance.
    await act(async () => {
      pendingTranscriptions[1].resolve({
        engine: "local-onnx",
        transcript: "First utterance",
        fallbackToBrowser: false,
        fallbackReason: null,
        speechDetected: true,
        bargeInDetected: false,
        rmsLevel: 0.3,
        durationMs: 300,
        activeSttModelId: "parakeet-tdt-0.6b-v2-int8",
      });
    });
    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledWith("First utterance");
      expect(pendingTranscriptions).toHaveLength(3);
    });

    // Now mute before the second utterance resolves -> stale success must be discarded.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Mute microphone" }));
    });
    await act(async () => {
      pendingTranscriptions[2].resolve({
        engine: "local-onnx",
        transcript: "Stale second utterance",
        fallbackToBrowser: false,
        fallbackReason: null,
        speechDetected: true,
        bargeInDetected: false,
        rmsLevel: 0.3,
        durationMs: 300,
        activeSttModelId: "parakeet-tdt-0.6b-v2-int8",
      });
      await Promise.resolve();
    });
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).not.toHaveBeenCalledWith("Stale second utterance");
  });
});
