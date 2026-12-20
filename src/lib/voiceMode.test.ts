import { describe, expect, it, vi } from "vitest";
import {
  createInitialVoiceModeState,
  createVoiceModeController,
  extractSpeakDirectives,
  isVoiceSpeakToolName,
  LOCAL_TRANSCRIPTION_AVAILABLE,
  transitionVoiceMode,
  voiceModeReducer,
} from "./voiceMode";

describe("voiceMode full-duplex state machine", () => {
  it("transitions across idle -> listening -> processing -> speaking -> listening", () => {
    let state = createInitialVoiceModeState();
    expect(state.phase).toBe("idle");
    expect(state.engine).toBe("os-speech");

    state = voiceModeReducer(state, { type: "START" });
    expect(state.enabled).toBe(true);
    expect(state.phase).toBe("listening");

    const submitted = transitionVoiceMode(state, {
      type: "FINAL_TRANSCRIPT",
      text: "Run the unit tests",
    });
    expect(submitted.state.phase).toBe("processing");
    expect(submitted.effect.submitTranscript).toBe("Run the unit tests");

    const speaking = transitionVoiceMode(submitted.state, {
      type: "AGENT_SPEAK_START",
      playbackId: "utt-1",
      chunks: ["Running the unit tests now.", "All checks passed."],
    });
    expect(speaking.state.phase).toBe("speaking");
    expect(speaking.effect.nextSpeakChunk).toEqual({
      playbackId: "utt-1",
      text: "Running the unit tests now.",
    });

    const secondChunk = transitionVoiceMode(speaking.state, {
      type: "AGENT_SPEAK_CHUNK_DONE",
      playbackId: "utt-1",
    });
    expect(secondChunk.state.phase).toBe("speaking");
    expect(secondChunk.effect.nextSpeakChunk).toEqual({
      playbackId: "utt-1",
      text: "All checks passed.",
    });

    const done = transitionVoiceMode(secondChunk.state, {
      type: "AGENT_SPEAK_CHUNK_DONE",
      playbackId: "utt-1",
    });
    expect(done.state.phase).toBe("listening");
    expect(done.state.activePlaybackId).toBeNull();
  });

  it("immediately cancels active TTS on user speech onset (barge-in) and ignores stale chunk completions", () => {
    const onCancelTts = vi.fn();
    const onSpeakChunk = vi.fn();
    const controller = createVoiceModeController({ onCancelTts, onSpeakChunk });

    controller.start("local-onnx");
    controller.handleAgentSpeak("utt-42", ["First chunk.", "Second chunk."]);
    expect(controller.getState().phase).toBe("speaking");
    expect(onSpeakChunk).toHaveBeenCalledTimes(1);

    const prevGeneration = controller.getState().playbackGeneration;
    controller.handleUserSpeechOnset(0.91);

    const afterBargeIn = controller.getState();
    expect(afterBargeIn.phase).toBe("interrupted");
    expect(afterBargeIn.activePlaybackId).toBeNull();
    expect(afterBargeIn.pendingSpeechQueue).toEqual([]);
    expect(afterBargeIn.bargeInCount).toBe(1);
    expect(afterBargeIn.playbackGeneration).toBe(prevGeneration + 1);
    expect(onCancelTts).toHaveBeenCalledWith("utt-42");

    // A stale completion from the cancelled TTS chunk must not advance playback.
    controller.handleTtsChunkFinished("utt-42");
    expect(onSpeakChunk).toHaveBeenCalledTimes(1);
    expect(controller.getState().phase).toBe("interrupted");

    // Next interim transcript transitions back into listening.
    controller.handleInterimTranscript("Actually stop");
    expect(controller.getState().phase).toBe("listening");
  });

  it("supports mute toggle and push-to-talk gating", () => {
    const onSubmitTranscript = vi.fn();
    const onCancelTts = vi.fn();
    const controller = createVoiceModeController({ onSubmitTranscript, onCancelTts });

    controller.start();
    controller.setInputMode("push-to-talk");

    // Speech onset without holding PTT is ignored.
    controller.handleInterimTranscript("ignored background chatter");
    expect(controller.getState().interimTranscript).toBe("");

    // Holding PTT accepts speech and submits on release.
    controller.pushToTalkDown();
    controller.handleInterimTranscript("Deploy staging build");
    expect(controller.getState().interimTranscript).toBe("Deploy staging build");
    controller.pushToTalkUp();
    expect(onSubmitTranscript).toHaveBeenCalledWith("Deploy staging build");
    expect(controller.getState().phase).toBe("processing");

    // Muting blocks speech onset and clears input level.
    controller.dispatch({ type: "INPUT_LEVEL", level: 0.7 });
    expect(controller.getState().inputLevel).toBe(0.7);
    controller.toggleMute();
    expect(controller.getState().isMuted).toBe(true);
    expect(controller.getState().inputLevel).toBe(0);
  });

  it("switches to local-onnx when verified local models and runner are ready, and falls back to os-speech otherwise", () => {
    expect(LOCAL_TRANSCRIPTION_AVAILABLE).toBe(true);

    let state = createInitialVoiceModeState();
    expect(state.engine).toBe("os-speech");

    state = voiceModeReducer(state, {
      type: "SET_MODEL_READINESS",
      readiness: {
        localOnnxReady: true,
        vadReady: true,
        sttReady: true,
        runnerAvailable: true,
        activeVadModelId: "silero-vad-v5",
        activeSttModelId: "parakeet-tdt-0.6b-v2-int8",
      },
    });
    expect(state.engine).toBe("local-onnx");

    state = voiceModeReducer(state, {
      type: "SET_MODEL_READINESS",
      readiness: {
        localOnnxReady: false,
        vadReady: true,
        sttReady: false,
        runnerAvailable: false,
        activeVadModelId: "silero-vad-v5",
        activeSttModelId: null,
      },
    });
    expect(state.engine).toBe("os-speech");
  });
});

describe("voice-only speak tool directive extraction", () => {
  it("recognizes direct and namespaced speak tool names", () => {
    expect(isVoiceSpeakToolName("speak")).toBe(true);
    expect(isVoiceSpeakToolName("terminalx_voice.speak")).toBe(true);
    expect(isVoiceSpeakToolName("mcp__terminalx_voice__speak")).toBe(true);
    expect(isVoiceSpeakToolName("run_command")).toBe(false);
    expect(isVoiceSpeakToolName("bash")).toBe(false);
  });

  it("extracts and sanitizes directives from tool calls and <speak> XML tags", () => {
    const directives = extractSpeakDirectives({
      toolCalls: [
        {
          name: "terminalx_voice.speak",
          arguments: JSON.stringify({
            text: "Build **passed**! See https://ci.example.com/run/9.",
          }),
        },
        {
          name: "read_file",
          arguments: { path: "src/lib/voiceMode.ts" },
        },
      ],
      text: "Verbose log omitted.\n<speak>Tests finished with ```ts\nconst x = 1;\n``` zero failures.</speak>",
    });

    expect(directives).toHaveLength(2);
    expect(directives[0]).toEqual({
      text: "Build passed! See a link",
      source: "tool-call",
      interruptible: true,
    });
    expect(directives[1]).toEqual({
      text: "Tests finished with Code snippet omitted. zero failures.",
      source: "xml-tag",
      interruptible: true,
    });
  });
});
