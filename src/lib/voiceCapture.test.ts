import { afterEach, describe, expect, it, vi } from "vitest";
import {
  computePcm16Rms,
  createDesktopMicCapture,
  float32ToPcm16,
  LinearResampler,
  pcm16ToBase64,
  resampleTo16kMono,
  VOICE_CAPTURE_SAMPLE_RATE_HZ,
  VOICE_CAPTURE_WORKLET_NAME,
  VoiceUtteranceCollector,
} from "./voiceCapture";

function makeTonePcm16(sampleCount: number, amplitude = 12_000, freqHz = 300): Int16Array {
  const out = new Int16Array(sampleCount);
  for (let i = 0; i < sampleCount; i += 1) {
    out[i] = Math.round(
      Math.sin((2 * Math.PI * freqHz * i) / VOICE_CAPTURE_SAMPLE_RATE_HZ) * amplitude,
    );
  }
  return out;
}

function makeToneFloat32(sampleCount: number, sampleRate: number, amplitude = 0.4, freqHz = 300): Float32Array {
  const out = new Float32Array(sampleCount);
  for (let i = 0; i < sampleCount; i += 1) {
    out[i] = Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * amplitude;
  }
  return out;
}

describe("voiceCapture DSP helpers", () => {
  it("resamples 48 kHz mono chunks cleanly to 16 kHz with seam continuity", () => {
    const resampler = new LinearResampler(48_000, 16_000);
    const first = new Float32Array(2_400);
    const second = new Float32Array(2_400);
    for (let i = 0; i < 2_400; i += 1) {
      first[i] = i / 4_800;
      second[i] = (i + 2_400) / 4_800;
    }
    const out1 = resampler.push(first);
    const out2 = resampler.push(second);
    expect(out1.length + out2.length).toBeGreaterThanOrEqual(1_598);
    expect(out1.length + out2.length).toBeLessThanOrEqual(1_601);
    expect(out2[0]).toBeGreaterThanOrEqual(out1[out1.length - 1]);

    const passthrough = resampleTo16kMono(new Float32Array([0.25, -0.5, 0.75]), 16_000);
    expect(Array.from(passthrough)).toEqual([0.25, -0.5, 0.75]);
  });

  it("converts Float32 to clamped PCM16, computes RMS, and encodes little-endian base64", () => {
    const pcm = float32ToPcm16(new Float32Array([-2, -1, 0, 0.5, 2, Number.NaN]));
    expect(Array.from(pcm)).toEqual([-32768, -32768, 0, 16384, 32767, 0]);

    expect(computePcm16Rms(new Int16Array(512))).toBe(0);
    expect(computePcm16Rms(new Int16Array([16384, -16384]))).toBeCloseTo(0.5, 4);

    const sample = new Int16Array([0x0102, -1]);
    const b64 = pcm16ToBase64(sample);
    const raw = Buffer.from(b64, "base64");
    expect(Array.from(raw)).toEqual([0x02, 0x01, 0xff, 0xff]);
  });
});

describe("VoiceUtteranceCollector", () => {
  it("endpoints hands-free utterances with pre-roll preservation and discards brief clicks", () => {
    const collector = new VoiceUtteranceCollector({
      confirmMs: 96,
      hangoverSilenceMs: 128,
      minUtteranceMs: 160,
      preRollMs: 64,
    });

    // Silence fills pre-roll.
    const preRoll = collector.pushPcm16(new Int16Array(512 * 3));
    expect(preRoll.speechOnset).toBe(false);
    expect(preRoll.utterances).toHaveLength(0);

    // Brief 32 ms click is discarded without triggering speech onset.
    const click = collector.pushPcm16(makeTonePcm16(512, 12_000));
    expect(click.speechOnset).toBe(false);
    const afterClick = collector.pushPcm16(new Int16Array(512 * 2));
    expect(afterClick.utterances).toHaveLength(0);

    // Sustained 256 ms speech triggers speech onset, then 160 ms silence finalizes the utterance.
    const speech = collector.pushPcm16(makeTonePcm16(512 * 8, 12_000));
    expect(speech.speechOnset).toBe(true);
    expect(speech.bargeIn).toBe(false);
    expect(speech.utterances).toHaveLength(0);

    const tail = collector.pushPcm16(new Int16Array(512 * 5));
    expect(tail.utterances).toHaveLength(1);
    const utt = tail.utterances[0];
    expect(utt.sampleRateHz).toBe(16_000);
    // Includes 64 ms pre-roll + speech + hangover silence.
    expect(utt.durationMs).toBeGreaterThanOrEqual(256 + 64);
    expect(utt.audioBase64.length).toBeGreaterThan(0);
    expect(utt.agentSpeaking).toBe(false);
  });

  it("applies elevated barge-in threshold when agent is speaking", () => {
    const collector = new VoiceUtteranceCollector({
      speechRmsThreshold: 0.018,
      bargeInRmsThreshold: 0.05,
      bargeInConfirmMs: 64,
      hangoverSilenceMs: 64,
      minUtteranceMs: 64,
    });
    collector.setAgentSpeaking(true);

    // Soft echo (~0.025 RMS) is ignored while agent is speaking.
    const echo = collector.pushPcm16(makeTonePcm16(512 * 4, 1_100));
    expect(echo.speechOnset).toBe(false);
    expect(echo.bargeIn).toBe(false);

    // Strong user speech triggers immediate barge-in.
    const barge = collector.pushPcm16(makeTonePcm16(512 * 3, 12_000));
    expect(barge.speechOnset).toBe(true);
    expect(barge.bargeIn).toBe(true);
  });

  it("buffers audio only while push-to-talk is held and emits on flush", () => {
    const collector = new VoiceUtteranceCollector();
    collector.setMode("push-to-talk");

    // Ignored when PTT is not held.
    const ignored = collector.pushPcm16(makeTonePcm16(1_600, 10_000));
    expect(ignored.rmsLevel).toBe(0);
    expect(collector.flush()).toBeNull();

    // Captures while held and flushes on release.
    collector.setPushToTalkActive(true);
    const whileHeld = collector.pushPcm16(makeTonePcm16(3_200, 10_000));
    expect(whileHeld.rmsLevel).toBeGreaterThan(0.1);
    expect(whileHeld.utterances).toHaveLength(0);

    collector.setPushToTalkActive(false);
    const flushed = collector.flush();
    expect(flushed).not.toBeNull();
    expect(flushed!.pcm16.length).toBe(3_200);
    expect(flushed!.durationMs).toBe(200);
    expect(flushed!.sampleRateHz).toBe(16_000);
    expect(collector.flush()).toBeNull();
  });

  it("keeps buffered push-to-talk audio intact when setPushToTalkActive(true) repeats (keyboard auto-repeat)", () => {
    const collector = new VoiceUtteranceCollector();
    collector.setMode("push-to-talk");
    collector.setPushToTalkActive(true);

    // Simulate 1,032 ms of speech (32 ms chunks + repeat activations as key auto-repeats).
    const chunkSamples = 512; // 32 ms at 16 kHz
    const totalChunks = 33; // 1,056 ms
    for (let i = 0; i < totalChunks; i += 1) {
      collector.pushPcm16(makeTonePcm16(chunkSamples, 10_000));
      collector.setPushToTalkActive(true); // idempotent repeat must NOT erase buffer
    }

    collector.setPushToTalkActive(false);
    const flushed = collector.flush();
    expect(flushed).not.toBeNull();
    expect(flushed!.pcm16.length).toBe(chunkSamples * totalChunks);
    expect(flushed!.durationMs).toBeGreaterThanOrEqual(1_032);
  });
});

describe("createDesktopMicCapture Web Audio pipeline", () => {
  const originalMediaDevices = navigator.mediaDevices;
  const originalAudioContext = (window as unknown as Record<string, unknown>).AudioContext;
  const originalWorkletNode = (window as unknown as Record<string, unknown>).AudioWorkletNode;

  afterEach(() => {
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      writable: true,
      value: originalMediaDevices,
    });
    Object.defineProperty(window, "AudioContext", {
      configurable: true,
      writable: true,
      value: originalAudioContext,
    });
    Object.defineProperty(window, "AudioWorkletNode", {
      configurable: true,
      writable: true,
      value: originalWorkletNode,
    });
    vi.restoreAllMocks();
  });

  it("captures via AudioWorkletNode, resamples to 16 kHz PCM16, emits utterance, and tears down cleanly", async () => {
    const trackStop = vi.fn();
    const ctxClose = vi.fn().mockResolvedValue(undefined);
    const addModule = vi.fn().mockResolvedValue(undefined);
    const workletPort: { onmessage: ((ev: { data: Float32Array }) => void) | null } = {
      onmessage: null,
    };

    class FakeAudioWorkletNode {
      port = workletPort;
      name: string;
      connect = vi.fn();
      disconnect = vi.fn();
      constructor(_ctx: unknown, name: string) {
        this.name = name;
      }
    }

    class FakeAudioContext {
      sampleRate = 48_000;
      state = "running";
      destination = {};
      audioWorklet = { addModule };
      createMediaStreamSource = vi.fn(() => ({
        connect: vi.fn(),
        disconnect: vi.fn(),
      }));
      createGain = vi.fn(() => ({
        gain: { value: 1 },
        connect: vi.fn(),
        disconnect: vi.fn(),
      }));
      close = ctxClose;
    }

    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      writable: true,
      value: {
        getUserMedia: vi.fn().mockResolvedValue({
          getTracks: () => [{ stop: trackStop }],
        }),
      },
    });
    Object.defineProperty(window, "AudioContext", {
      configurable: true,
      writable: true,
      value: FakeAudioContext,
    });
    Object.defineProperty(window, "AudioWorkletNode", {
      configurable: true,
      writable: true,
      value: FakeAudioWorkletNode,
    });

    const onLevel = vi.fn();
    const onSpeechOnset = vi.fn();
    const onUtterance = vi.fn();

    const capture = createDesktopMicCapture({
      collectorConfig: {
        confirmMs: 64,
        hangoverSilenceMs: 96,
        minUtteranceMs: 128,
        preRollMs: 32,
      },
      onLevel,
      onSpeechOnset,
      onUtterance,
    });

    await capture.start();
    expect(capture.isActive()).toBe(true);
    expect(addModule).toHaveBeenCalledWith("/voice-capture-worklet.js");

    // Feed 300 ms of 48 kHz speech followed by 200 ms of silence via worklet port.
    workletPort.onmessage?.({ data: makeToneFloat32(14_400, 48_000, 0.4) });
    workletPort.onmessage?.({ data: new Float32Array(9_600) });

    expect(onLevel).toHaveBeenCalled();
    expect(onSpeechOnset).toHaveBeenCalledWith(false);
    expect(onUtterance).toHaveBeenCalledTimes(1);
    const emitted = onUtterance.mock.calls[0][0];
    expect(emitted.sampleRateHz).toBe(16_000);
    expect(emitted.audioBase64.length).toBeGreaterThan(20);
    expect(VOICE_CAPTURE_WORKLET_NAME).toBe("terminalx-voice-capture-processor");

    capture.stop();
    expect(capture.isActive()).toBe(false);
    expect(trackStop).toHaveBeenCalledTimes(1);
    expect(ctxClose).toHaveBeenCalledTimes(1);
  });

  it("falls back to ScriptProcessorNode when AudioWorklet is unavailable", async () => {
    const trackStop = vi.fn();
    let capturedProcessor: {
      onaudioprocess: ((ev: { inputBuffer: { getChannelData: (c: number) => Float32Array } }) => void) | null;
      connect: ReturnType<typeof vi.fn>;
      disconnect: ReturnType<typeof vi.fn>;
    } | null = null;

    class FakeLegacyAudioContext {
      sampleRate = 16_000;
      state = "running";
      destination = {};
      createMediaStreamSource = vi.fn(() => ({
        connect: vi.fn(),
        disconnect: vi.fn(),
      }));
      createGain = vi.fn(() => ({
        gain: { value: 1 },
        connect: vi.fn(),
        disconnect: vi.fn(),
      }));
      createScriptProcessor = vi.fn(() => {
        capturedProcessor = {
          onaudioprocess: null,
          connect: vi.fn(),
          disconnect: vi.fn(),
        };
        return capturedProcessor;
      });
      close = vi.fn().mockResolvedValue(undefined);
    }

    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      writable: true,
      value: {
        getUserMedia: vi.fn().mockResolvedValue({
          getTracks: () => [{ stop: trackStop }],
        }),
      },
    });
    Object.defineProperty(window, "AudioContext", {
      configurable: true,
      writable: true,
      value: FakeLegacyAudioContext,
    });
    Object.defineProperty(window, "AudioWorkletNode", {
      configurable: true,
      writable: true,
      value: undefined,
    });

    const onUtterance = vi.fn();
    const capture = createDesktopMicCapture({
      inputMode: "push-to-talk",
      pushToTalkActive: true,
      onUtterance,
    });

    await capture.start();
    expect(capturedProcessor).not.toBeNull();
    capturedProcessor!.onaudioprocess?.({
      inputBuffer: { getChannelData: () => makeToneFloat32(3_200, 16_000, 0.3) },
    });

    capture.setPushToTalkActive(false);
    capture.flush();

    expect(onUtterance).toHaveBeenCalledTimes(1);
    expect(onUtterance.mock.calls[0][0].pcm16.length).toBe(3_200);
    capture.stop();
    expect(trackStop).toHaveBeenCalledTimes(1);
  });

  it("stops media tracks and closes AudioContext immediately when stop() is called while resume() is pending", async () => {
    const trackStop = vi.fn();
    const ctxClose = vi.fn().mockResolvedValue(undefined);
    const createMediaStreamSource = vi.fn(() => ({
      connect: vi.fn(),
      disconnect: vi.fn(),
    }));
    let resolveResume!: () => void;
    const resumePromise = new Promise<void>((resolve) => {
      resolveResume = resolve;
    });

    class FakeSuspendedAudioContext {
      sampleRate = 16_000;
      state = "suspended";
      destination = {};
      resume = vi.fn(() => resumePromise);
      createMediaStreamSource = createMediaStreamSource;
      createGain = vi.fn(() => ({
        gain: { value: 1 },
        connect: vi.fn(),
        disconnect: vi.fn(),
      }));
      createScriptProcessor = vi.fn(() => ({
        onaudioprocess: null,
        connect: vi.fn(),
        disconnect: vi.fn(),
      }));
      close = ctxClose;
    }

    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      writable: true,
      value: {
        getUserMedia: vi.fn().mockResolvedValue({
          getTracks: () => [{ stop: trackStop }],
        }),
      },
    });
    Object.defineProperty(window, "AudioContext", {
      configurable: true,
      writable: true,
      value: FakeSuspendedAudioContext,
    });
    Object.defineProperty(window, "AudioWorkletNode", {
      configurable: true,
      writable: true,
      value: undefined,
    });

    const capture = createDesktopMicCapture();
    const startPromise = capture.start();

    // Wait a microtask tick so getUserMedia resolves and start() is awaiting ctx.resume().
    await Promise.resolve();
    await Promise.resolve();

    // Stop while resume() is still pending -> tracks and AudioContext must be released immediately.
    capture.stop();
    expect(trackStop).toHaveBeenCalledTimes(1);
    expect(ctxClose).toHaveBeenCalledTimes(1);
    expect(capture.isActive()).toBe(false);

    // Late resolution of resume() must not activate capture or connect audio nodes.
    resolveResume();
    await startPromise;
    expect(capture.isActive()).toBe(false);
    expect(createMediaStreamSource).not.toHaveBeenCalled();
  });

  it("closes AudioContext and stops tracks when ctx.resume() rejects", async () => {
    const trackStop = vi.fn();
    const ctxClose = vi.fn().mockResolvedValue(undefined);
    const onError = vi.fn();

    class FakeFailingResumeAudioContext {
      sampleRate = 16_000;
      state = "suspended";
      destination = {};
      resume = vi.fn().mockRejectedValue(new Error("Autoplay blocked"));
      createMediaStreamSource = vi.fn();
      createGain = vi.fn();
      close = ctxClose;
    }

    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      writable: true,
      value: {
        getUserMedia: vi.fn().mockResolvedValue({
          getTracks: () => [{ stop: trackStop }],
        }),
      },
    });
    Object.defineProperty(window, "AudioContext", {
      configurable: true,
      writable: true,
      value: FakeFailingResumeAudioContext,
    });

    const capture = createDesktopMicCapture({ onError });
    await expect(capture.start()).rejects.toThrow("Autoplay blocked");
    expect(trackStop).toHaveBeenCalledTimes(1);
    expect(ctxClose).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(expect.stringContaining("Autoplay blocked"));
    expect(capture.isActive()).toBe(false);
  });
});
