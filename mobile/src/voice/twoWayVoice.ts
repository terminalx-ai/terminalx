/**
 * Mobile Full-Duplex Two-Way Voice Bridge (PRO-617).
 *
 * Bridges Expo/React Native voice workflows across:
 * - `expo-two-way-audio` (MIT) echo-cancelled simultaneous capture + PCM playback
 * - iOS 26+ on-device Apple Speech (`SpeechAnalyzer`) capability detection
 * - Echo-cancelled barge-in state transitions (`idle` | `listening` | `processing` | `speaking` | `interrupted`)
 * - Graceful non-crashing fallback when native modules are unavailable (Expo Go / Vitest / web)
 */

import { requireOptionalNativeModule } from "expo";

export type MobileVoicePhase =
  | "idle"
  | "listening"
  | "processing"
  | "speaking"
  | "interrupted";

export type MobileVoiceBackend =
  | "two-way-audio-apple-speech"
  | "two-way-audio-remote-stt"
  | "os-speech-fallback"
  | "unavailable";

export interface NativeEventSubscription {
  remove(): void;
}

export interface MicrophonePermissionResult {
  granted: boolean;
}

/**
 * Minimal runtime contract for the `expo-two-way-audio` native module.
 * Loaded dynamically or injected in tests so Expo Go and Vitest never fail to resolve it.
 */
export interface ExpoTwoWayAudioNativeModule {
  initialize(): Promise<boolean>;
  tearDown(): void;
  toggleRecording(value: boolean): boolean;
  releaseAudioSession?: () => void;
  playPCMData(data: Uint8Array): void;
  stopPlayback?: () => void;
  getMicrophonePermissionsAsync(): Promise<MicrophonePermissionResult>;
  requestMicrophonePermissionsAsync(): Promise<MicrophonePermissionResult>;
  addExpoTwoWayAudioEventListener(
    event: "onMicrophoneData",
    listener: (event: { data: Uint8Array }) => void,
  ): NativeEventSubscription;
  addExpoTwoWayAudioEventListener(
    event: "onInputVolumeLevelData",
    listener: (event: { data: number }) => void,
  ): NativeEventSubscription;
  addExpoTwoWayAudioEventListener(
    event: "onAudioInterruption",
    listener: (event: { data: string }) => void,
  ): NativeEventSubscription;
}

export interface MobilePlatformInfo {
  os: "ios" | "android" | "web" | "unknown";
  osVersion: string | number;
  /** True when running inside Expo Go where custom native audio modules are not linked. */
  isExpoGo?: boolean;
  /** Optional explicit signal from `expo-speech-recognition` whether on-device recognition is supported. */
  supportsOnDeviceSpeech?: boolean;
}

export interface MobileVoiceCapabilities {
  hasTwoWayAudio: boolean;
  hasHardwareEchoCancellation: boolean;
  hasIos26OnDeviceAppleSpeech: boolean;
  recommendedBackend: MobileVoiceBackend;
  fallbackReason: string | null;
}

export interface TwoWayVoiceSnapshot {
  phase: MobileVoicePhase;
  enabled: boolean;
  isMuted: boolean;
  isCapturePaused: boolean;
  echoCancellationActive: boolean;
  backend: MobileVoiceBackend;
  capabilities: MobileVoiceCapabilities;
  inputLevel: number;
  playbackGeneration: number;
  bargeInCount: number;
  lastError: string | null;
}

export interface TwoWayVoiceCallbacks {
  onCapturePcm?: (pcm: Uint8Array) => void;
  onBargeIn?: (info: { level: number; playbackGeneration: number }) => void;
  onPlaybackCancelled?: (playbackGeneration: number) => void;
  onAudioInterrupted?: (reason: "blocked" | "capture_paused" | "capture_resumed") => void;
  onStateChange?: (snapshot: TwoWayVoiceSnapshot) => void;
}

export interface TwoWayVoiceOptions {
  /** Override platform detection (useful in tests or custom native bridges). */
  platform?: MobilePlatformInfo;
  /** Override native `expo-two-way-audio` module loader (return null to simulate Expo Go / Vitest). */
  loadNativeModule?: () => ExpoTwoWayAudioNativeModule | null;
  /** Normalized volume threshold `[0, 1]` to trigger barge-in when hardware AEC is active. */
  aecBargeInThreshold?: number;
  /** Higher fallback threshold `[0, 1]` when hardware AEC is unavailable. */
  fallbackBargeInThreshold?: number;
  /** Number of consecutive frames above threshold required to confirm barge-in. */
  bargeInConfirmFrames?: number;
  callbacks?: TwoWayVoiceCallbacks;
}

const DEFAULT_AEC_BARGE_IN_THRESHOLD = 0.28;
const DEFAULT_FALLBACK_BARGE_IN_THRESHOLD = 0.62;
const DEFAULT_BARGE_IN_CONFIRM_FRAMES = 2;

/**
 * Parses a major numeric version from `Platform.Version` (`"26.0.1"` -> `26`, `35` -> `35`).
 */
export function parseMajorOsVersion(version: string | number | undefined): number {
  if (typeof version === "number") {
    return Number.isFinite(version) ? Math.floor(version) : 0;
  }
  if (typeof version !== "string") {
    return 0;
  }
  const match = version.trim().match(/^(\d+)/);
  return match ? Number.parseInt(match[1], 10) : 0;
}

/**
 * Detects whether iOS 26+ on-device Apple Speech (`SpeechAnalyzer`) is available.
 */
export function supportsIos26OnDeviceAppleSpeech(platform: MobilePlatformInfo): boolean {
  if (platform.os !== "ios") {
    return false;
  }
  if (platform.supportsOnDeviceSpeech === false) {
    return false;
  }
  return parseMajorOsVersion(platform.osVersion) >= 26;
}

export interface NativeTwoWayAudioProbeResult {
  linked: boolean;
  source: "expo-native" | "js-package" | "none";
  module: ExpoTwoWayAudioNativeModule | null;
}

/**
 * Validates that a dynamically resolved candidate implements the required
 * `expo-two-way-audio` native module surface.
 */
export function isValidExpoTwoWayAudioModule(
  candidate: unknown,
): candidate is ExpoTwoWayAudioNativeModule {
  if (!candidate || typeof candidate !== "object") {
    return false;
  }
  const mod = candidate as Partial<ExpoTwoWayAudioNativeModule>;
  return (
    typeof mod.initialize === "function" &&
    typeof mod.tearDown === "function" &&
    typeof mod.toggleRecording === "function" &&
    typeof mod.playPCMData === "function" &&
    typeof mod.getMicrophonePermissionsAsync === "function" &&
    typeof mod.requestMicrophonePermissionsAsync === "function" &&
    typeof mod.addExpoTwoWayAudioEventListener === "function"
  );
}

/**
 * Probes whether native `expo-two-way-audio` is linked via Expo Modules or a
 * runtime JS bridge without throwing in Expo Go, Jest/Vitest, or simulator builds.
 */
export function probeExpoTwoWayAudio(): NativeTwoWayAudioProbeResult {
  try {
    const expoNative = requireOptionalNativeModule<unknown>("ExpoTwoWayAudio");
    if (isValidExpoTwoWayAudioModule(expoNative)) {
      return { linked: true, source: "expo-native", module: expoNative };
    }
  } catch {
    // Ignore missing Expo native bridge in non-native runtimes.
  }

  try {
    // Dynamic runtime lookup avoids static bundler errors when the optional package is absent.
    const maybeRequire = (globalThis as { require?: (id: string) => unknown }).require;
    if (typeof maybeRequire === "function") {
      const mod = maybeRequire("expo-two-way-audio");
      if (isValidExpoTwoWayAudioModule(mod)) {
        return { linked: true, source: "js-package", module: mod };
      }
    }
  } catch {
    // Package not installed or native module not linked.
  }

  return { linked: false, source: "none", module: null };
}

/**
 * Attempts to resolve `expo-two-way-audio` safely without throwing in Expo Go or Vitest.
 */
export function tryLoadExpoTwoWayAudio(): ExpoTwoWayAudioNativeModule | null {
  return probeExpoTwoWayAudio().module;
}

function detectDefaultPlatform(): MobilePlatformInfo {
  const maybeNavigator = (globalThis as { navigator?: { product?: string } }).navigator;
  if (maybeNavigator?.product === "ReactNative") {
    return { os: "unknown", osVersion: 0 };
  }
  return { os: "web", osVersion: 0 };
}

/**
 * Inspects platform and native module availability to choose the optimal mobile voice pipeline.
 */
export function detectMobileVoiceCapabilities(
  platform: MobilePlatformInfo,
  nativeModule: ExpoTwoWayAudioNativeModule | null,
): MobileVoiceCapabilities {
  const hasIos26OnDeviceAppleSpeech = supportsIos26OnDeviceAppleSpeech(platform);
  const hasTwoWayAudio = !platform.isExpoGo && nativeModule !== null;
  const hasHardwareEchoCancellation =
    hasTwoWayAudio && (platform.os === "ios" || platform.os === "android");

  if (hasTwoWayAudio && hasIos26OnDeviceAppleSpeech) {
    return {
      hasTwoWayAudio: true,
      hasHardwareEchoCancellation,
      hasIos26OnDeviceAppleSpeech: true,
      recommendedBackend: "two-way-audio-apple-speech",
      fallbackReason: null,
    };
  }

  if (hasTwoWayAudio) {
    return {
      hasTwoWayAudio: true,
      hasHardwareEchoCancellation,
      hasIos26OnDeviceAppleSpeech: false,
      recommendedBackend: "two-way-audio-remote-stt",
      fallbackReason: null,
    };
  }

  if (platform.isExpoGo) {
    return {
      hasTwoWayAudio: false,
      hasHardwareEchoCancellation: false,
      hasIos26OnDeviceAppleSpeech,
      recommendedBackend: "os-speech-fallback",
      fallbackReason:
        "expo-two-way-audio is unavailable in Expo Go; falling back to OS speech recognition.",
    };
  }

  if (platform.os === "ios" || platform.os === "android") {
    return {
      hasTwoWayAudio: false,
      hasHardwareEchoCancellation: false,
      hasIos26OnDeviceAppleSpeech,
      recommendedBackend: "os-speech-fallback",
      fallbackReason:
        "expo-two-way-audio native module is not linked; using OS speech fallback.",
    };
  }

  return {
    hasTwoWayAudio: false,
    hasHardwareEchoCancellation: false,
    hasIos26OnDeviceAppleSpeech: false,
    recommendedBackend: "unavailable",
    fallbackReason: "Two-way native voice audio is unavailable on this runtime.",
  };
}

export interface TwoWayVoiceController {
  getSnapshot(): TwoWayVoiceSnapshot;
  subscribe(listener: (snapshot: TwoWayVoiceSnapshot) => void): () => void;
  start(): Promise<{ ok: boolean; fallback: boolean; reason?: string }>;
  stop(): Promise<void>;
  destroy(): Promise<void>;
  toggleMute(): boolean;
  setMuted(muted: boolean): void;
  markProcessing(): void;
  playAssistantPcm(pcm: Uint8Array): boolean;
  markAssistantSpeechFinished(): void;
  interrupt(resumeListening?: boolean): void;
  /** Direct volume-level injection (used by native events or fallback speech engines). */
  handleInputVolume(level: number): void;
}

function clampLevel(level: number): number {
  if (!Number.isFinite(level)) return 0;
  return Math.max(0, Math.min(1, level));
}

/**
 * Creates a full-duplex mobile voice controller with echo-cancelled barge-in and
 * automatic graceful fallback when `expo-two-way-audio` is unavailable.
 */
export function createTwoWayVoiceController(
  options: TwoWayVoiceOptions = {},
): TwoWayVoiceController {
  const platform = options.platform ?? detectDefaultPlatform();
  const nativeModule = options.loadNativeModule
    ? options.loadNativeModule()
    : tryLoadExpoTwoWayAudio();
  const capabilities = detectMobileVoiceCapabilities(platform, nativeModule);
  const callbacks = options.callbacks ?? {};

  const aecThreshold = options.aecBargeInThreshold ?? DEFAULT_AEC_BARGE_IN_THRESHOLD;
  const fallbackThreshold =
    options.fallbackBargeInThreshold ?? DEFAULT_FALLBACK_BARGE_IN_THRESHOLD;
  const confirmFrames = Math.max(
    1,
    options.bargeInConfirmFrames ?? DEFAULT_BARGE_IN_CONFIRM_FRAMES,
  );

  let snapshot: TwoWayVoiceSnapshot = {
    phase: "idle",
    enabled: false,
    isMuted: false,
    isCapturePaused: false,
    echoCancellationActive: capabilities.hasHardwareEchoCancellation,
    backend: capabilities.recommendedBackend,
    capabilities,
    inputLevel: 0,
    playbackGeneration: 0,
    bargeInCount: 0,
    lastError: null,
  };

  const listeners = new Set<(next: TwoWayVoiceSnapshot) => void>();
  let subscriptions: NativeEventSubscription[] = [];
  let nativeInitialized = false;
  let consecutiveBargeInFrames = 0;
  let startGeneration = 0;
  let latestStartGeneration = 0;
  let destroyed = false;

  function isStartStale(gen: number): boolean {
    return destroyed || startGeneration !== gen;
  }

  function teardownStaleStart(
    mod: ExpoTwoWayAudioNativeModule,
    initializedByStaleStart: boolean,
  ): void {
    const stoppedOrDestroyed = destroyed || startGeneration !== latestStartGeneration;
    if (!stoppedOrDestroyed) {
      return;
    }

    clearNativeSubscriptions();
    try {
      mod.toggleRecording(false);
    } catch {
      // Ignore native stop errors during stale-start cleanup.
    }
    try {
      mod.stopPlayback?.();
    } catch {
      // Ignore playback stop errors during stale-start cleanup.
    }
    try {
      mod.releaseAudioSession?.();
    } catch {
      // Ignore audio session release errors during stale-start cleanup.
    }

    if (destroyed && (nativeInitialized || initializedByStaleStart)) {
      try {
        mod.tearDown();
      } catch {
        // Ignore native teardown failures during stale-start cleanup.
      }
      nativeInitialized = false;
    }
  }

  function updateSnapshot(patch: Partial<TwoWayVoiceSnapshot>): void {
    snapshot = { ...snapshot, ...patch };
    callbacks.onStateChange?.(snapshot);
    for (const listener of listeners) {
      listener(snapshot);
    }
  }

  function clearNativeSubscriptions(): void {
    for (const sub of subscriptions) {
      try {
        sub.remove();
      } catch {
        // Ignore teardown errors from already-unmounted native emitters.
      }
    }
    subscriptions = [];
  }

  function triggerBargeIn(level: number): void {
    const nextGeneration = snapshot.playbackGeneration + 1;
    consecutiveBargeInFrames = 0;
    try {
      nativeModule?.stopPlayback?.();
    } catch {
      // Ignore native stop errors if player already drained.
    }
    updateSnapshot({
      phase: "interrupted",
      playbackGeneration: nextGeneration,
      bargeInCount: snapshot.bargeInCount + 1,
    });
    callbacks.onPlaybackCancelled?.(nextGeneration);
    callbacks.onBargeIn?.({ level, playbackGeneration: nextGeneration });
  }

  function handleInputVolume(rawLevel: number): void {
    if (!snapshot.enabled || snapshot.isMuted || snapshot.isCapturePaused) {
      consecutiveBargeInFrames = 0;
      if (snapshot.inputLevel !== 0) {
        updateSnapshot({ inputLevel: 0 });
      }
      return;
    }

    const level = clampLevel(rawLevel);
    if (level !== snapshot.inputLevel) {
      updateSnapshot({ inputLevel: level });
    }

    if (snapshot.phase === "speaking") {
      const threshold = snapshot.echoCancellationActive
        ? aecThreshold
        : fallbackThreshold;
      if (level >= threshold) {
        consecutiveBargeInFrames += 1;
        if (consecutiveBargeInFrames >= confirmFrames) {
          triggerBargeIn(level);
        }
      } else {
        consecutiveBargeInFrames = 0;
      }
      return;
    }

    if (snapshot.phase === "interrupted" && level >= aecThreshold * 0.5) {
      updateSnapshot({ phase: "listening" });
    }
  }

  function attachNativeListeners(mod: ExpoTwoWayAudioNativeModule): void {
    clearNativeSubscriptions();
    subscriptions.push(
      mod.addExpoTwoWayAudioEventListener("onMicrophoneData", (event) => {
        if (!snapshot.enabled || snapshot.isMuted || snapshot.isCapturePaused) {
          return;
        }
        callbacks.onCapturePcm?.(event.data);
      }),
    );
    subscriptions.push(
      mod.addExpoTwoWayAudioEventListener("onInputVolumeLevelData", (event) => {
        handleInputVolume(event.data);
      }),
    );
    subscriptions.push(
      mod.addExpoTwoWayAudioEventListener("onAudioInterruption", (event) => {
        if (event.data === "capture_paused") {
          updateSnapshot({ isCapturePaused: true, inputLevel: 0 });
          callbacks.onAudioInterrupted?.("capture_paused");
          return;
        }
        if (event.data === "capture_resumed") {
          updateSnapshot({ isCapturePaused: false });
          callbacks.onAudioInterrupted?.("capture_resumed");
          return;
        }
        if (event.data === "blocked") {
          consecutiveBargeInFrames = 0;
          updateSnapshot({
            enabled: false,
            phase: "idle",
            isCapturePaused: false,
            inputLevel: 0,
            lastError: "Audio session interrupted by another app.",
          });
          callbacks.onAudioInterrupted?.("blocked");
        }
      }),
    );
  }

  async function start(): Promise<{ ok: boolean; fallback: boolean; reason?: string }> {
    if (destroyed) {
      return { ok: false, fallback: true, reason: "Voice controller has been destroyed." };
    }
    if (snapshot.enabled) {
      return {
        ok: true,
        fallback: !capabilities.hasTwoWayAudio,
        reason: capabilities.fallbackReason ?? undefined,
      };
    }

    const gen = ++startGeneration;
    latestStartGeneration = gen;
    consecutiveBargeInFrames = 0;

    if (!nativeModule || !capabilities.hasTwoWayAudio) {
      if (isStartStale(gen)) {
        return {
          ok: false,
          fallback: true,
          reason: destroyed
            ? "Voice controller has been destroyed."
            : "Voice start was cancelled.",
        };
      }
      const fallbackActive = capabilities.recommendedBackend === "os-speech-fallback";
      updateSnapshot({
        enabled: fallbackActive,
        phase: fallbackActive ? "listening" : "idle",
        echoCancellationActive: false,
        lastError: fallbackActive ? null : capabilities.fallbackReason,
      });
      return {
        ok: fallbackActive,
        fallback: true,
        reason: capabilities.fallbackReason ?? undefined,
      };
    }

    let permission: MicrophonePermissionResult;
    try {
      permission = await nativeModule.requestMicrophonePermissionsAsync();
    } catch (error) {
      if (isStartStale(gen)) {
        teardownStaleStart(nativeModule, false);
        return {
          ok: false,
          fallback: false,
          reason: destroyed
            ? "Voice controller has been destroyed."
            : "Voice start was cancelled.",
        };
      }
      const reason =
        error instanceof Error
          ? error.message
          : "Failed to request microphone permission for voice mode.";
      updateSnapshot({ enabled: false, phase: "idle", lastError: reason });
      return { ok: false, fallback: false, reason };
    }
    if (isStartStale(gen)) {
      teardownStaleStart(nativeModule, false);
      return {
        ok: false,
        fallback: false,
        reason: destroyed
          ? "Voice controller has been destroyed."
          : "Voice start was cancelled.",
      };
    }
    if (!permission.granted) {
      const reason = "Microphone permission is required for full-duplex voice mode.";
      updateSnapshot({ enabled: false, phase: "idle", lastError: reason });
      return { ok: false, fallback: false, reason };
    }

    let initializedThisCall = false;
    if (!nativeInitialized) {
      try {
        const ready = await nativeModule.initialize();
        if (ready) {
          initializedThisCall = true;
          nativeInitialized = true;
        }
        if (isStartStale(gen)) {
          teardownStaleStart(nativeModule, initializedThisCall);
          return {
            ok: false,
            fallback: false,
            reason: destroyed
              ? "Voice controller has been destroyed."
              : "Voice start was cancelled.",
          };
        }
        if (!ready) {
          const reason = "Failed to initialize native two-way audio engine.";
          updateSnapshot({ enabled: false, phase: "idle", lastError: reason });
          return { ok: false, fallback: false, reason };
        }
      } catch (error) {
        if (isStartStale(gen)) {
          teardownStaleStart(nativeModule, false);
          return {
            ok: false,
            fallback: false,
            reason: destroyed
              ? "Voice controller has been destroyed."
              : "Voice start was cancelled.",
          };
        }
        const reason =
          error instanceof Error
            ? error.message
            : "Failed to initialize native two-way audio engine.";
        updateSnapshot({ enabled: false, phase: "idle", lastError: reason });
        return { ok: false, fallback: false, reason };
      }
    }

    if (isStartStale(gen)) {
      teardownStaleStart(nativeModule, initializedThisCall);
      return {
        ok: false,
        fallback: false,
        reason: destroyed
          ? "Voice controller has been destroyed."
          : "Voice start was cancelled.",
      };
    }

    try {
      attachNativeListeners(nativeModule);
      const recordingStarted = nativeModule.toggleRecording(true);
      if (isStartStale(gen)) {
        teardownStaleStart(nativeModule, initializedThisCall);
        return {
          ok: false,
          fallback: false,
          reason: destroyed
            ? "Voice controller has been destroyed."
            : "Voice start was cancelled.",
        };
      }
      if (!recordingStarted) {
        clearNativeSubscriptions();
        const reason = "Failed to start native microphone capture.";
        updateSnapshot({ enabled: false, phase: "idle", lastError: reason });
        return { ok: false, fallback: false, reason };
      }
    } catch (error) {
      clearNativeSubscriptions();
      if (isStartStale(gen)) {
        teardownStaleStart(nativeModule, initializedThisCall);
        return {
          ok: false,
          fallback: false,
          reason: destroyed
            ? "Voice controller has been destroyed."
            : "Voice start was cancelled.",
        };
      }
      const reason =
        error instanceof Error
          ? error.message
          : "Failed to start native microphone capture.";
      updateSnapshot({ enabled: false, phase: "idle", lastError: reason });
      return { ok: false, fallback: false, reason };
    }

    if (isStartStale(gen)) {
      teardownStaleStart(nativeModule, initializedThisCall);
      return {
        ok: false,
        fallback: false,
        reason: destroyed
          ? "Voice controller has been destroyed."
          : "Voice start was cancelled.",
      };
    }

    updateSnapshot({
      enabled: true,
      phase: "listening",
      isCapturePaused: false,
      echoCancellationActive: capabilities.hasHardwareEchoCancellation,
      lastError: null,
    });
    return { ok: true, fallback: false };
  }

  async function stop(): Promise<void> {
    startGeneration += 1;
    consecutiveBargeInFrames = 0;
    const wasSpeaking = snapshot.phase === "speaking";
    const nextGeneration = wasSpeaking
      ? snapshot.playbackGeneration + 1
      : snapshot.playbackGeneration;

    if (nativeModule && capabilities.hasTwoWayAudio) {
      try {
        nativeModule.toggleRecording(false);
      } catch {
        // Ignore native stop failures during teardown.
      }
      try {
        nativeModule.stopPlayback?.();
      } catch {
        // Ignore playback stop errors.
      }
      try {
        nativeModule.releaseAudioSession?.();
      } catch {
        // Ignore audio session release errors.
      }
    }

    clearNativeSubscriptions();
    updateSnapshot({
      enabled: false,
      phase: "idle",
      isCapturePaused: false,
      inputLevel: 0,
      playbackGeneration: nextGeneration,
    });

    if (wasSpeaking) {
      callbacks.onPlaybackCancelled?.(nextGeneration);
    }
  }

  async function destroy(): Promise<void> {
    destroyed = true;
    startGeneration += 1;
    await stop();
    if (nativeModule && nativeInitialized) {
      try {
        nativeModule.tearDown();
      } catch {
        // Ignore native teardown failures.
      }
      nativeInitialized = false;
    }
    listeners.clear();
  }

  function setMuted(muted: boolean): void {
    consecutiveBargeInFrames = 0;
    updateSnapshot({
      isMuted: muted,
      inputLevel: muted ? 0 : snapshot.inputLevel,
    });
  }

  function toggleMute(): boolean {
    const nextMuted = !snapshot.isMuted;
    setMuted(nextMuted);
    return nextMuted;
  }

  function markProcessing(): void {
    if (!snapshot.enabled) return;
    consecutiveBargeInFrames = 0;
    updateSnapshot({ phase: "processing" });
  }

  function playAssistantPcm(pcm: Uint8Array): boolean {
    if (!snapshot.enabled || pcm.byteLength === 0) {
      return false;
    }
    if (snapshot.phase !== "speaking") {
      consecutiveBargeInFrames = 0;
      updateSnapshot({ phase: "speaking" });
    }
    if (nativeModule && capabilities.hasTwoWayAudio) {
      try {
        nativeModule.playPCMData(pcm);
        return true;
      } catch (error) {
        updateSnapshot({
          lastError:
            error instanceof Error ? error.message : "Failed to play assistant audio frame.",
        });
        return false;
      }
    }
    return false;
  }

  function markAssistantSpeechFinished(): void {
    if (!snapshot.enabled || snapshot.phase !== "speaking") {
      return;
    }
    consecutiveBargeInFrames = 0;
    updateSnapshot({ phase: "listening" });
  }

  function interrupt(resumeListening = false): void {
    if (!snapshot.enabled) return;
    const nextGeneration = snapshot.playbackGeneration + 1;
    const wasSpeaking = snapshot.phase === "speaking";
    consecutiveBargeInFrames = 0;
    try {
      nativeModule?.stopPlayback?.();
    } catch {
      // Ignore stop errors.
    }
    updateSnapshot({
      phase: resumeListening ? "listening" : "interrupted",
      playbackGeneration: nextGeneration,
      bargeInCount: wasSpeaking ? snapshot.bargeInCount + 1 : snapshot.bargeInCount,
    });
    callbacks.onPlaybackCancelled?.(nextGeneration);
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    start,
    stop,
    destroy,
    toggleMute,
    setMuted,
    markProcessing,
    playAssistantPcm,
    markAssistantSpeechFinished,
    interrupt,
    handleInputVolume,
  };
}
