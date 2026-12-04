// @vitest-environment jsdom
import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExpoTwoWayAudioNativeModule } from "@mobile/voice/twoWayVoice";
import { useDictation } from "./useDictation";
import { useTwoWayVoice } from "./useTwoWayVoice";

const speech = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown) => void>(),
  module: {
    start: vi.fn(),
    stop: vi.fn(),
    abort: vi.fn(),
    requestPermissionsAsync: vi.fn(async () => ({ granted: true })),
  },
}));

vi.mock("react-native", () => ({
  Platform: { OS: "ios", Version: "26.1" },
}));

vi.mock("expo-speech-recognition", () => ({
  ExpoSpeechRecognitionModule: speech.module,
  useSpeechRecognitionEvent: (name: string, handler: (event: unknown) => void) => {
    speech.handlers.set(name, handler);
  },
}));

function createFakeNativeModule(): ExpoTwoWayAudioNativeModule & {
  stopPlayback: ReturnType<typeof vi.fn<() => void>>;
  playPCMData: ReturnType<typeof vi.fn<(data: Uint8Array) => void>>;
  tearDown: ReturnType<typeof vi.fn<() => void>>;
} {
  return {
    initialize: vi.fn(async () => true),
    tearDown: vi.fn<() => void>(),
    toggleRecording: vi.fn(() => true),
    releaseAudioSession: vi.fn<() => void>(),
    playPCMData: vi.fn<(data: Uint8Array) => void>(),
    stopPlayback: vi.fn<() => void>(),
    getMicrophonePermissionsAsync: vi.fn(async () => ({ granted: true })),
    requestMicrophonePermissionsAsync: vi.fn(async () => ({ granted: true })),
    addExpoTwoWayAudioEventListener: vi.fn(() => ({ remove: vi.fn() })),
  };
}

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  speech.handlers.clear();
  for (const fn of Object.values(speech.module)) fn.mockClear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

describe("PRO-617 mobile useTwoWayVoice + useDictation bridge", () => {
  it("bridges dictation volume readings into twoWayVoice for barge-in on iOS 26+", async () => {
    const nativeMod = createFakeNativeModule();
    const onBargeIn = vi.fn();
    const probe: {
      voice: ReturnType<typeof useTwoWayVoice> | null;
      dictation: ReturnType<typeof useDictation> | null;
    } = { voice: null, dictation: null };

    function Probe() {
      const voice = useTwoWayVoice({
        platform: { os: "ios", osVersion: "26.1" },
        loadNativeModule: () => nativeMod,
        bargeInConfirmFrames: 2,
        onBargeIn,
      });
      const dictation = useDictation(() => {}, {
        onVolumeLevel: (level) => {
          if (voice.active) voice.handleInputVolume(level);
        },
      });
      useEffect(() => {
        probe.voice = voice;
        probe.dictation = dictation;
      });
      return null;
    }

    await act(async () => root.render(<Probe />));

    expect(probe.voice!.backend).toBe("two-way-audio-apple-speech");
    expect(probe.voice!.capabilities.hasIos26OnDeviceAppleSpeech).toBe(true);
    expect(probe.voice!.capabilities.hasHardwareEchoCancellation).toBe(true);

    await act(async () => {
      const res = await probe.voice!.start();
      expect(res.ok).toBe(true);
      expect(res.fallback).toBe(false);
    });
    expect(probe.voice!.active).toBe(true);
    expect(probe.voice!.phase).toBe("listening");

    // Start playing assistant PCM audio.
    await act(async () => {
      const played = probe.voice!.playAssistantPcm(new Uint8Array([1, 2, 3, 4]));
      expect(played).toBe(true);
    });
    expect(probe.voice!.phase).toBe("speaking");

    // Two loud dictation volume readings trigger barge-in cancellation.
    await act(async () => {
      speech.handlers.get("volumechange")?.({ value: 5 });
      speech.handlers.get("volumechange")?.({ value: 6 });
    });

    expect(onBargeIn).toHaveBeenCalledTimes(1);
    expect(nativeMod.stopPlayback).toHaveBeenCalled();
    expect(probe.voice!.phase).toBe("interrupted");
  });

  it("falls back cleanly to OS speech in Expo Go when native module is unavailable", async () => {
    const probe: { voice: ReturnType<typeof useTwoWayVoice> | null } = { voice: null };

    function Probe() {
      const voice = useTwoWayVoice({
        platform: { os: "ios", osVersion: "26.0", isExpoGo: true },
        loadNativeModule: () => null,
      });
      useEffect(() => {
        probe.voice = voice;
      });
      return null;
    }

    await act(async () => root.render(<Probe />));

    expect(probe.voice!.backend).toBe("os-speech-fallback");
    await act(async () => {
      const result = await probe.voice!.start();
      expect(result.ok).toBe(true);
      expect(result.fallback).toBe(true);
    });
    expect(probe.voice!.active).toBe(true);
    expect(probe.voice!.phase).toBe("listening");
  });
});
