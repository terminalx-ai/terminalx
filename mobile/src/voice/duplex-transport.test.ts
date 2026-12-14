import { describe, expect, it, vi } from "vitest";
import {
  createDuplexVoiceTransport,
  encodeBytesToBase64,
  MAX_VOICE_PCM_CHUNK_BYTES,
  splitPcm16Frames,
  type DuplexVoiceApi,
} from "./duplex-transport";
import type { ExpoTwoWayAudioNativeModule } from "./twoWayVoice";

function createFakeNativeTwoWayAudio() {
  const listeners = new Map<string, Set<(event: { data: unknown }) => void>>();
  const emit = (eventName: string, data: unknown) => {
    for (const handler of listeners.get(eventName) ?? []) {
      handler({ data });
    }
  };
  const native: ExpoTwoWayAudioNativeModule = {
    initialize: vi.fn(async () => true),
    tearDown: vi.fn(),
    toggleRecording: vi.fn(() => true),
    releaseAudioSession: vi.fn(),
    playPCMData: vi.fn(),
    stopPlayback: vi.fn(),
    getMicrophonePermissionsAsync: vi.fn(async () => ({ granted: true })),
    requestMicrophonePermissionsAsync: vi.fn(async () => ({ granted: true })),
    addExpoTwoWayAudioEventListener: vi.fn((event: string, listener: (e: { data: unknown }) => void) => {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(listener);
      return { remove: () => set?.delete(listener) };
    }) as ExpoTwoWayAudioNativeModule["addExpoTwoWayAudioEventListener"],
  };
  return { native, emit };
}

function createFakeVoiceApi(overrides: Partial<DuplexVoiceApi> = {}): DuplexVoiceApi {
  return {
    hasVoiceDuplex: vi.fn<DuplexVoiceApi["hasVoiceDuplex"]>(async () => true),
    voiceStatus: vi.fn<DuplexVoiceApi["voiceStatus"]>(async () => ({
      available: true,
      active: false,
      state: "idle",
      voiceSessionId: null,
      sessionId: "s1",
      tabId: "t1",
      sampleRateHz: 16000,
      maxChunkBytes: MAX_VOICE_PCM_CHUNK_BYTES,
      vadReady: true,
      sttReady: true,
      ttsReady: true,
      supportedSampleRates: [16000, 24000],
      sttEngines: ["apple"],
      ttsEngines: ["speech_chunks"],
    })),
    voiceStart: vi.fn<DuplexVoiceApi["voiceStart"]>(async ({ sessionId, tabId, sampleRateHz, vadMode, bargeInEnabled }) => ({
      ok: true,
      value: {
        voiceSessionId: "vs-1",
        sessionId,
        tabId: tabId ?? null,
        state: "listening",
        sampleRateHz: sampleRateHz ?? 16000,
        vadMode: vadMode ?? "hands_free",
        bargeInEnabled: bargeInEnabled ?? true,
        maxChunkBytes: MAX_VOICE_PCM_CHUNK_BYTES,
      },
    })),
    voiceStop: vi.fn<DuplexVoiceApi["voiceStop"]>(async (params) => ({
      ok: true,
      value: {
        stopped: true,
        voiceSessionId: params?.voiceSessionId ?? "vs-1",
        state: "idle",
        finalTranscript: "ship it",
        durationMs: 2500,
      },
    })),
    voiceInterrupt: vi.fn<DuplexVoiceApi["voiceInterrupt"]>(async (params) => ({
      ok: true,
      value: { interrupted: true, voiceSessionId: params?.voiceSessionId ?? "vs-1", state: "interrupted" },
    })),
    voiceSendAudioChunk: vi.fn<DuplexVoiceApi["voiceSendAudioChunk"]>(async ({ voiceSessionId, seq }) => ({
      ok: true,
      value: {
        voiceSessionId,
        seq,
        acceptedBytes: 4,
        state: "listening",
        vadPhase: "speaking",
        speechActive: true,
        bargeInDetected: false,
        utteranceEnded: false,
        rms: 0.25,
        transcript: "hello",
      },
    })),
    ...overrides,
  };
}

describe("PRO-642: DuplexVoiceTransport", () => {
  it("splits PCM16 frames strictly <= 128 KiB with even byte length and encodes base64", () => {
    const oddOversized = new Uint8Array(MAX_VOICE_PCM_CHUNK_BYTES + 11);
    const frames = splitPcm16Frames(oddOversized);
    expect(frames).toHaveLength(2);
    expect(frames[0]!.byteLength).toBe(MAX_VOICE_PCM_CHUNK_BYTES);
    expect(frames[1]!.byteLength).toBe(10); // odd trailing byte trimmed to keep PCM16 alignment
    expect(encodeBytesToBase64(new Uint8Array([0, 1, 2, 3]))).toBe("AAECAw==");
  });

  it("bridges native capture, barge-in interrupt, audio interruptions, route changes, and stop to HostApi voice.* RPCs", async () => {
    const { native, emit } = createFakeNativeTwoWayAudio();
    const api = createFakeVoiceApi();
    const onTranscript = vi.fn();
    const onBargeIn = vi.fn();

    const transport = createDuplexVoiceTransport({
      api,
      sessionId: "s1",
      tabId: "t1",
      platform: { os: "ios", osVersion: "26.1" },
      loadNativeModule: () => native,
      onTranscript,
      onBargeIn,
    });

    const status = await transport.refreshHostStatus();
    expect(status?.available).toBe(true);

    const started = await transport.start({ vadMode: "hands_free" });
    expect(started).toEqual({ ok: true, fallback: false, reason: undefined });
    expect(transport.getSnapshot().active).toBe(true);
    expect(transport.getSnapshot().voiceSessionId).toBe("vs-1");

    // Captured PCM frames stream to voice.sendAudioChunk
    emit("onMicrophoneData", new Uint8Array([1, 2, 3, 4]));
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
    expect(api.voiceSendAudioChunk).toHaveBeenCalledWith(
      expect.objectContaining({
        voiceSessionId: "vs-1",
        seq: 1,
        pcm16Base64: "AQIDBA==",
        sampleRateHz: 16000,
      }),
    );
    expect(onTranscript).toHaveBeenCalledWith("hello", false);

    // Assistant playback + local AEC barge-in forwards voice.interrupt
    transport.playAssistantPcm(new Uint8Array([9, 8, 7, 6]));
    emit("onInputVolumeLevelData", 0.5);
    emit("onInputVolumeLevelData", 0.55);
    expect(onBargeIn).toHaveBeenCalledWith(expect.objectContaining({ source: "local_aec" }));
    expect(api.voiceInterrupt).toHaveBeenCalledWith({
      voiceSessionId: "vs-1",
      sessionId: "s1",
      reason: "barge_in",
    });

    // Audio route change & capture pause/resume
    transport.handleAudioRouteChange("bluetooth", "AirPods Pro");
    expect(transport.getSnapshot().audioRouteNotice).toContain("AirPods Pro");

    emit("onAudioInterruption", "capture_paused");
    expect(transport.getSnapshot().interruptionReason).toBe("capture_paused");
    emit("onAudioInterruption", "capture_resumed");
    expect(transport.getSnapshot().interruptionReason).toBeNull();

    // Stop flushes and surfaces final transcript
    const stopRes = await transport.stop(true);
    expect(stopRes?.finalTranscript).toBe("ship it");
    expect(transport.getSnapshot().active).toBe(false);
    expect(transport.getSnapshot().phase).toBe("idle");
    await transport.destroy();
  });

  it("degrades cleanly when host lacks voiceDuplex or native module is absent", async () => {
    const olderApi = createFakeVoiceApi({ hasVoiceDuplex: vi.fn(async () => false) });
    const transport = createDuplexVoiceTransport({
      api: olderApi,
      sessionId: "s1",
      platform: { os: "web", osVersion: 0 },
      loadNativeModule: () => null,
    });

    const res = await transport.start();
    expect(res.ok).toBe(false);
    expect(transport.getSnapshot().hostSupported).toBe(false);
    expect(olderApi.voiceStart).not.toHaveBeenCalled();
    await transport.destroy();
  });
});
