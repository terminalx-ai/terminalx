/**
 * React Native hook bridging `twoWayVoice.ts` (PRO-617) into mobile screens.
 *
 * Manages controller lifecycle, hardware AEC / iOS 26+ Apple Speech capability
 * detection, barge-in callbacks, and clean teardown on unmount without crashing
 * in Expo Go or Vitest environments.
 */
import Constants from "expo-constants";
import { useCallback, useEffect, useRef, useState } from "react";
import { Platform } from "react-native";
import {
  createTwoWayVoiceController,
  type ExpoTwoWayAudioNativeModule,
  type MobilePlatformInfo,
  type TwoWayVoiceCallbacks,
  type TwoWayVoiceController,
  type TwoWayVoiceSnapshot,
} from "@mobile/voice/twoWayVoice";

export interface UseTwoWayVoiceOptions {
  platform?: MobilePlatformInfo;
  loadNativeModule?: () => ExpoTwoWayAudioNativeModule | null;
  aecBargeInThreshold?: number;
  fallbackBargeInThreshold?: number;
  bargeInConfirmFrames?: number;
  onCapturePcm?: TwoWayVoiceCallbacks["onCapturePcm"];
  onBargeIn?: TwoWayVoiceCallbacks["onBargeIn"];
  onPlaybackCancelled?: TwoWayVoiceCallbacks["onPlaybackCancelled"];
  onAudioInterrupted?: TwoWayVoiceCallbacks["onAudioInterrupted"];
}

function detectReactNativePlatform(): MobilePlatformInfo {
  const rawOs = Platform?.OS;
  const os: MobilePlatformInfo["os"] =
    rawOs === "ios" || rawOs === "android" || rawOs === "web" ? rawOs : "unknown";
  const osVersion = Platform?.Version ?? 0;
  const runtimeConstants = Constants as {
    executionEnvironment?: string;
    appOwnership?: string;
  } | null;
  const isExpoGo =
    runtimeConstants?.executionEnvironment === "storeClient" ||
    runtimeConstants?.appOwnership === "expo";
  return { os, osVersion, ...(isExpoGo ? { isExpoGo: true } : {}) };
}

export function useTwoWayVoice(options: UseTwoWayVoiceOptions = {}) {
  const callbacksRef = useRef({
    onCapturePcm: options.onCapturePcm,
    onBargeIn: options.onBargeIn,
    onPlaybackCancelled: options.onPlaybackCancelled,
    onAudioInterrupted: options.onAudioInterrupted,
  });
  callbacksRef.current = {
    onCapturePcm: options.onCapturePcm,
    onBargeIn: options.onBargeIn,
    onPlaybackCancelled: options.onPlaybackCancelled,
    onAudioInterrupted: options.onAudioInterrupted,
  };

  const controllerRef = useRef<TwoWayVoiceController | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = createTwoWayVoiceController({
      platform: options.platform ?? detectReactNativePlatform(),
      loadNativeModule: options.loadNativeModule,
      aecBargeInThreshold: options.aecBargeInThreshold,
      fallbackBargeInThreshold: options.fallbackBargeInThreshold,
      bargeInConfirmFrames: options.bargeInConfirmFrames,
      callbacks: {
        onCapturePcm: (pcm) => callbacksRef.current.onCapturePcm?.(pcm),
        onBargeIn: (info) => callbacksRef.current.onBargeIn?.(info),
        onPlaybackCancelled: (gen) => callbacksRef.current.onPlaybackCancelled?.(gen),
        onAudioInterrupted: (reason) => callbacksRef.current.onAudioInterrupted?.(reason),
      },
    });
  }

  const controller = controllerRef.current;
  const [snapshot, setSnapshot] = useState<TwoWayVoiceSnapshot>(() => controller.getSnapshot());

  useEffect(() => {
    const unsubscribe = controller.subscribe(setSnapshot);
    return () => {
      unsubscribe();
      void controller.destroy();
    };
  }, [controller]);

  const start = useCallback(() => controller.start(), [controller]);
  const stop = useCallback(() => controller.stop(), [controller]);
  const toggle = useCallback(async () => {
    if (controller.getSnapshot().enabled) {
      await controller.stop();
      return { ok: true, fallback: !controller.getSnapshot().capabilities.hasTwoWayAudio };
    }
    return controller.start();
  }, [controller]);
  const toggleMute = useCallback(() => controller.toggleMute(), [controller]);
  const setMuted = useCallback((muted: boolean) => controller.setMuted(muted), [controller]);
  const markProcessing = useCallback(() => controller.markProcessing(), [controller]);
  const playAssistantPcm = useCallback(
    (pcm: Uint8Array) => controller.playAssistantPcm(pcm),
    [controller],
  );
  const markAssistantSpeechFinished = useCallback(
    () => controller.markAssistantSpeechFinished(),
    [controller],
  );
  const interrupt = useCallback(
    (resumeListening?: boolean) => controller.interrupt(resumeListening),
    [controller],
  );
  const handleInputVolume = useCallback(
    (level: number) => controller.handleInputVolume(level),
    [controller],
  );

  return {
    snapshot,
    active: snapshot.enabled,
    phase: snapshot.phase,
    backend: snapshot.backend,
    capabilities: snapshot.capabilities,
    start,
    stop,
    toggle,
    toggleMute,
    setMuted,
    markProcessing,
    playAssistantPcm,
    markAssistantSpeechFinished,
    interrupt,
    handleInputVolume,
  };
}
