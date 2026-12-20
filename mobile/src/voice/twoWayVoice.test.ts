import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createTwoWayVoiceController,
  detectMobileVoiceCapabilities,
  isValidExpoTwoWayAudioModule,
  parseMajorOsVersion,
  probeExpoTwoWayAudio,
  supportsIos26OnDeviceAppleSpeech,
  tryLoadExpoTwoWayAudio,
  type ExpoTwoWayAudioNativeModule,
} from "./twoWayVoice";

function createFakeNativeTwoWayAudio() {
  const listeners = new Map<string, Set<(event: any) => void>>();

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
    addExpoTwoWayAudioEventListener: vi.fn(
      (event: string, listener: (e: any) => void) => {
        let set = listeners.get(event);
        if (!set) {
          set = new Set();
          listeners.set(event, set);
        }
        set.add(listener);
        return {
          remove: () => {
            set?.delete(listener);
          },
        };
      },
    ) as ExpoTwoWayAudioNativeModule["addExpoTwoWayAudioEventListener"],
  };

  return { native, emit };
}

describe("mobile voice capability detection", () => {
  it("detects iOS 26+ on-device Apple Speech + expo-two-way-audio", () => {
    expect(parseMajorOsVersion("26.1.2")).toBe(26);
    expect(parseMajorOsVersion(18)).toBe(18);
    expect(supportsIos26OnDeviceAppleSpeech({ os: "ios", osVersion: "26.0" })).toBe(true);
    expect(supportsIos26OnDeviceAppleSpeech({ os: "ios", osVersion: "18.4" })).toBe(false);
    expect(supportsIos26OnDeviceAppleSpeech({ os: "android", osVersion: 35 })).toBe(false);

    const { native } = createFakeNativeTwoWayAudio();
    const ios26 = detectMobileVoiceCapabilities(
      { os: "ios", osVersion: "26.0" },
      native,
    );
    expect(ios26.hasTwoWayAudio).toBe(true);
    expect(ios26.hasHardwareEchoCancellation).toBe(true);
    expect(ios26.hasIos26OnDeviceAppleSpeech).toBe(true);
    expect(ios26.recommendedBackend).toBe("two-way-audio-apple-speech");
    expect(ios26.fallbackReason).toBeNull();

    const android = detectMobileVoiceCapabilities(
      { os: "android", osVersion: 35 },
      native,
    );
    expect(android.recommendedBackend).toBe("two-way-audio-remote-stt");
    expect(android.hasHardwareEchoCancellation).toBe(true);
  });

  it("gracefully falls back when native module is unavailable in Expo Go or Vitest", async () => {
    const expoGoController = createTwoWayVoiceController({
      platform: { os: "ios", osVersion: "26.0", isExpoGo: true },
      loadNativeModule: () => null,
    });

    const startRes = await expoGoController.start();
    expect(startRes.ok).toBe(true);
    expect(startRes.fallback).toBe(true);
    expect(startRes.reason).toContain("Expo Go");
    expect(expoGoController.getSnapshot().backend).toBe("os-speech-fallback");
    expect(expoGoController.getSnapshot().echoCancellationActive).toBe(false);

    const vitestWebController = createTwoWayVoiceController({
      platform: { os: "web", osVersion: 0 },
      loadNativeModule: () => null,
    });
    const webRes = await vitestWebController.start();
    expect(webRes.ok).toBe(false);
    expect(webRes.fallback).toBe(true);
    expect(vitestWebController.getSnapshot().backend).toBe("unavailable");
  });
});

describe("TwoWayVoiceController echo-cancelled full-duplex & barge-in", () => {
  it("streams PCM capture, plays assistant PCM, and triggers echo-cancelled barge-in", async () => {
    const { native, emit } = createFakeNativeTwoWayAudio();
    const onCapturePcm = vi.fn();
    const onBargeIn = vi.fn();
    const onPlaybackCancelled = vi.fn();

    const controller = createTwoWayVoiceController({
      platform: { os: "ios", osVersion: "26.1" },
      loadNativeModule: () => native,
      aecBargeInThreshold: 0.3,
      bargeInConfirmFrames: 2,
      callbacks: { onCapturePcm, onBargeIn, onPlaybackCancelled },
    });

    const started = await controller.start();
    expect(started).toEqual({ ok: true, fallback: false });
    expect(controller.getSnapshot().phase).toBe("listening");
    expect(controller.getSnapshot().echoCancellationActive).toBe(true);

    // Microphone PCM reaches callback while unmuted.
    const micFrame = new Uint8Array([1, 2, 3, 4]);
    emit("onMicrophoneData", micFrame);
    expect(onCapturePcm).toHaveBeenCalledWith(micFrame);

    // Transition into processing then assistant speaking.
    controller.markProcessing();
    expect(controller.getSnapshot().phase).toBe("processing");

    const ttsFrame = new Uint8Array([9, 8, 7, 6]);
    expect(controller.playAssistantPcm(ttsFrame)).toBe(true);
    expect(native.playPCMData).toHaveBeenCalledWith(ttsFrame);
    expect(controller.getSnapshot().phase).toBe("speaking");

    // Single brief spike does not trigger barge-in yet.
    emit("onInputVolumeLevelData", 0.42);
    expect(controller.getSnapshot().phase).toBe("speaking");

    // Second consecutive loud frame confirms echo-cancelled barge-in and stops playback.
    emit("onInputVolumeLevelData", 0.51);
    expect(controller.getSnapshot().phase).toBe("interrupted");
    expect(controller.getSnapshot().bargeInCount).toBe(1);
    expect(controller.getSnapshot().playbackGeneration).toBe(1);
    expect(native.stopPlayback).toHaveBeenCalledTimes(1);
    expect(onPlaybackCancelled).toHaveBeenCalledWith(1);
    expect(onBargeIn).toHaveBeenCalledWith({ level: 0.51, playbackGeneration: 1 });

    // Clean stop releases audio session and tears down on destroy.
    await controller.stop();
    expect(native.toggleRecording).toHaveBeenCalledWith(false);
    expect(native.releaseAudioSession).toHaveBeenCalledTimes(1);
    expect(controller.getSnapshot().phase).toBe("idle");

    await controller.destroy();
    expect(native.tearDown).toHaveBeenCalledTimes(1);
  });

  it("handles OS audio interruptions and mute gating cleanly", async () => {
    const { native, emit } = createFakeNativeTwoWayAudio();
    const onCapturePcm = vi.fn();
    const onAudioInterrupted = vi.fn();

    const controller = createTwoWayVoiceController({
      platform: { os: "ios", osVersion: "26.0" },
      loadNativeModule: () => native,
      callbacks: { onCapturePcm, onAudioInterrupted },
    });

    await controller.start();

    controller.toggleMute();
    expect(controller.getSnapshot().isMuted).toBe(true);
    emit("onMicrophoneData", new Uint8Array([1, 2]));
    expect(onCapturePcm).not.toHaveBeenCalled();

    controller.setMuted(false);
    emit("onAudioInterruption", "capture_paused");
    expect(controller.getSnapshot().isCapturePaused).toBe(true);
    expect(onAudioInterrupted).toHaveBeenCalledWith("capture_paused");

    emit("onAudioInterruption", "capture_resumed");
    expect(controller.getSnapshot().isCapturePaused).toBe(false);
    expect(onAudioInterrupted).toHaveBeenCalledWith("capture_resumed");

    emit("onAudioInterruption", "blocked");
    expect(controller.getSnapshot().enabled).toBe(false);
    expect(controller.getSnapshot().phase).toBe("idle");
    expect(onAudioInterrupted).toHaveBeenCalledWith("blocked");
  });
});

describe("expo-two-way-audio native probing & runtime error resilience", () => {
  afterEach(() => {
    delete (globalThis as { require?: unknown }).require;
  });

  it("validates module contract and probes safely when unlinked or malformed in Vitest/simulator", () => {
    expect(isValidExpoTwoWayAudioModule(null)).toBe(false);
    expect(isValidExpoTwoWayAudioModule({ initialize: () => true })).toBe(false);

    const { native } = createFakeNativeTwoWayAudio();
    expect(isValidExpoTwoWayAudioModule(native)).toBe(true);

    // Without native module or require hook, probe returns none without throwing
    expect(probeExpoTwoWayAudio()).toEqual({ linked: false, source: "none", module: null });
    expect(tryLoadExpoTwoWayAudio()).toBeNull();

    // Runtime require returning malformed object is rejected safely
    (globalThis as { require?: (id: string) => unknown }).require = () => ({ initialize: vi.fn() });
    expect(probeExpoTwoWayAudio()).toEqual({ linked: false, source: "none", module: null });

    // Runtime require throwing is caught safely
    (globalThis as { require?: (id: string) => unknown }).require = () => {
      throw new Error("Cannot find module 'expo-two-way-audio'");
    };
    expect(probeExpoTwoWayAudio()).toEqual({ linked: false, source: "none", module: null });

    // Runtime require returning valid contract resolves cleanly as js-package
    (globalThis as { require?: (id: string) => unknown }).require = (id: string) =>
      id === "expo-two-way-audio" ? native : null;
    expect(probeExpoTwoWayAudio()).toEqual({ linked: true, source: "js-package", module: native });
    expect(tryLoadExpoTwoWayAudio()).toBe(native);
  });

  it("handles native permission, initialize, recording, and playback exceptions without rejecting", async () => {
    const { native } = createFakeNativeTwoWayAudio();
    native.requestMicrophonePermissionsAsync = vi.fn(async () => {
      throw new Error("Audio session unavailable in simulator");
    });

    const permFail = createTwoWayVoiceController({
      platform: { os: "ios", osVersion: "26.1" },
      loadNativeModule: () => native,
    });
    const permRes = await permFail.start();
    expect(permRes).toEqual({
      ok: false,
      fallback: false,
      reason: "Audio session unavailable in simulator",
    });
    expect(permFail.getSnapshot().phase).toBe("idle");
    expect(permFail.getSnapshot().lastError).toBe("Audio session unavailable in simulator");

    // Initialize throwing leaves controller clean and non-active
    const { native: initThrows } = createFakeNativeTwoWayAudio();
    initThrows.initialize = vi.fn(async () => {
      throw new Error("AVAudioEngine failed to start");
    });
    const initCtrl = createTwoWayVoiceController({
      platform: { os: "ios", osVersion: "26.1" },
      loadNativeModule: () => initThrows,
    });
    expect(await initCtrl.start()).toEqual({
      ok: false,
      fallback: false,
      reason: "AVAudioEngine failed to start",
    });
    expect(initCtrl.getSnapshot().enabled).toBe(false);

    // playPCMData throwing returns false and records lastError instead of crashing
    const { native: playThrows } = createFakeNativeTwoWayAudio();
    playThrows.playPCMData = vi.fn(() => {
      throw new Error("Playback buffer underrun");
    });
    const playCtrl = createTwoWayVoiceController({
      platform: { os: "android", osVersion: 36 },
      loadNativeModule: () => playThrows,
    });
    expect((await playCtrl.start()).ok).toBe(true);
    expect(playCtrl.playAssistantPcm(new Uint8Array([1, 2, 3, 4]))).toBe(false);
    expect(playCtrl.getSnapshot().lastError).toBe("Playback buffer underrun");

    await playCtrl.destroy();
    expect(playThrows.tearDown).toHaveBeenCalledTimes(1);
    expect((await playCtrl.start()).ok).toBe(false);
  });

  it("never restarts recording when destroy() runs mid-flight during delayed native initialization", async () => {
    const { native } = createFakeNativeTwoWayAudio();
    let resolveInitialize!: (ready: boolean) => void;
    let initializeStarted!: () => void;
    const initializeCalled = new Promise<void>((resolve) => {
      initializeStarted = resolve;
    });

    native.initialize = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveInitialize = resolve;
          initializeStarted();
        }),
    );

    const controller = createTwoWayVoiceController({
      platform: { os: "ios", osVersion: "26.1" },
      loadNativeModule: () => native,
    });

    const startPromise = controller.start();
    await initializeCalled;

    // Destroy while initialize() is still pending
    await controller.destroy();
    expect(controller.getSnapshot().enabled).toBe(false);
    expect(controller.getSnapshot().phase).toBe("idle");

    // Late resolution of initialize() must tear down and never enable recording
    resolveInitialize(true);
    const startResult = await startPromise;

    expect(startResult.ok).toBe(false);
    expect(controller.getSnapshot().enabled).toBe(false);
    expect(controller.getSnapshot().phase).toBe("idle");
    expect(native.toggleRecording).not.toHaveBeenCalledWith(true);
    expect(native.addExpoTwoWayAudioEventListener).not.toHaveBeenCalled();
    expect(native.tearDown).toHaveBeenCalledTimes(1);
    expect((await controller.start()).ok).toBe(false);
  });

  it("never initializes or starts recording when destroy() runs during delayed permission prompt", async () => {
    const { native } = createFakeNativeTwoWayAudio();
    let resolvePerm!: (res: { granted: boolean }) => void;
    let permStarted!: () => void;
    const permCalled = new Promise<void>((resolve) => {
      permStarted = resolve;
    });

    native.requestMicrophonePermissionsAsync = vi.fn(
      () =>
        new Promise<{ granted: boolean }>((resolve) => {
          resolvePerm = resolve;
          permStarted();
        }),
    );

    const controller = createTwoWayVoiceController({
      platform: { os: "ios", osVersion: "26.1" },
      loadNativeModule: () => native,
    });

    const startPromise = controller.start();
    await permCalled;

    await controller.destroy();
    resolvePerm({ granted: true });
    const startResult = await startPromise;

    expect(startResult.ok).toBe(false);
    expect(controller.getSnapshot().enabled).toBe(false);
    expect(controller.getSnapshot().phase).toBe("idle");
    expect(native.initialize).not.toHaveBeenCalled();
    expect(native.toggleRecording).not.toHaveBeenCalledWith(true);
    expect(native.addExpoTwoWayAudioEventListener).not.toHaveBeenCalled();
  });

  it("cancels in-flight start cleanly when stop() runs mid-init while allowing a subsequent start()", async () => {
    const { native } = createFakeNativeTwoWayAudio();
    let resolveInitialize!: (ready: boolean) => void;
    let initializeStarted!: () => void;
    const initializeCalled = new Promise<void>((resolve) => {
      initializeStarted = resolve;
    });

    native.initialize = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveInitialize = resolve;
          initializeStarted();
        }),
    );

    const controller = createTwoWayVoiceController({
      platform: { os: "ios", osVersion: "26.1" },
      loadNativeModule: () => native,
    });

    const firstStart = controller.start();
    await initializeCalled;

    await controller.stop();
    resolveInitialize(true);
    const firstResult = await firstStart;

    expect(firstResult.ok).toBe(false);
    expect(controller.getSnapshot().enabled).toBe(false);
    expect(controller.getSnapshot().phase).toBe("idle");
    expect(native.toggleRecording).not.toHaveBeenCalledWith(true);
    expect(native.addExpoTwoWayAudioEventListener).not.toHaveBeenCalled();
    expect(native.tearDown).not.toHaveBeenCalled();
    expect(native.releaseAudioSession).toHaveBeenCalled();

    // Subsequent start succeeds cleanly because controller was stopped, not destroyed
    const secondResult = await controller.start();
    expect(secondResult).toEqual({ ok: true, fallback: false });
    expect(controller.getSnapshot().enabled).toBe(true);
    expect(controller.getSnapshot().phase).toBe("listening");
    expect(native.toggleRecording).toHaveBeenCalledWith(true);
  });
});
