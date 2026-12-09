import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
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

function VoiceHarness({
  turns,
  onSubmitTranscript,
}: {
  turns?: Turn[];
  onSubmitTranscript?: (text: string) => void;
}) {
  const session = useVoiceModeSession({ turns, onSubmitTranscript });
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

  it("toggles VoiceModeBar, queries voice_model_status, and submits finalized speech transcripts", async () => {
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "voice_model_status") {
        return {
          modelsRoot: "/tmp/models",
          localOnnxReady: true,
          vadReady: true,
          sttReady: true,
          ttsReady: false,
          activeVadModelId: "silero-vad-v5",
          activeSttModelId: "sherpa-onnx-moonshine",
          activeTtsModelId: null,
          models: [],
        };
      }
      return null;
    });

    const onSubmit = vi.fn();
    render(<VoiceHarness onSubmitTranscript={onSubmit} />);

    // Tray is hidden until toggled on.
    expect(screen.queryByRole("region", { name: "Full-duplex voice mode" })).toBeNull();

    await act(async () => {
      fireEvent.click(screen.getByTestId("composer-voice-mode-toggle"));
    });

    expect(screen.getByRole("region", { name: "Full-duplex voice mode" })).toBeTruthy();
    expect(screen.getByTestId("voice-state-badge").textContent).toContain("Listening");
    expect(FakeSpeechRecognition.lastInstance?.started).toBe(true);

    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith("voice_model_status", { modelsDir: null });
      expect(screen.getByTestId("voice-engine-badge").textContent).toContain("Local ONNX");
    });

    // Simulate a finalized spoken utterance from SpeechRecognition.
    await act(async () => {
      FakeSpeechRecognition.lastInstance?.onresult?.({
        resultIndex: 0,
        results: [{ isFinal: true, 0: { transcript: "Run the test suite" } }],
      });
    });

    expect(onSubmit).toHaveBeenCalledWith("Run the test suite");
    expect(screen.getByTestId("voice-state-badge").textContent).toContain("Processing");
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

  it("prepares local ONNX models folder via Setup ONNX and bridges PCM utterances with honest browser fallback", async () => {
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "voice_model_status") {
        return {
          modelsRoot: "/tmp/local-speech",
          localOnnxReady: false,
          vadReady: false,
          sttReady: false,
          ttsReady: false,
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
            activeVadModelId: null,
            activeSttModelId: null,
            activeTtsModelId: null,
            models: [],
          },
        };
      }
      if (cmd === "transcribe_voice_utterance") {
        return {
          engine: "local-onnx",
          transcript: "Check deployment health",
          fallbackToBrowser: false,
          fallbackReason: null,
          speechDetected: true,
          bargeInDetected: false,
          rmsLevel: 0.42,
          durationMs: 650,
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
        "using OS Speech fallback",
      );
    });

    // Bridge a PCM utterance chunk through transcribe_voice_utterance -> submits transcript.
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
      expect(onSubmit).toHaveBeenCalledWith("Check deployment health");
      expect(screen.getByTestId("voice-engine-badge").textContent).toContain("Local ONNX");
    });
  });
});
