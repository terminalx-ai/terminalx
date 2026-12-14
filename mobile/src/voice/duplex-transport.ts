/**
 * PRO-642: Full-Duplex Voice Transport Adapter.
 *
 * Bridges `TwoWayVoiceController` (`twoWayVoice.ts`) to `HostApi` `voice.*`
 * RPCs (`voice.status`, `voice.start`, `voice.stop`, `voice.interrupt`,
 * `voice.sendAudioChunk`) with:
 * - Graceful lazy adapter for native `expo-two-way-audio` (zero crashes in Expo Go/web/Vitest)
 * - Strict 128 KiB even-byte PCM16 chunk splitting + base64 encoding
 * - Echo-cancelled barge-in forwarding to `voice.interrupt`
 * - Audio session interruption & route-change tracking (speaker/earpiece/bluetooth/wired)
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type {
  HostApi,
  VoiceInterruptResult,
  VoiceSendAudioChunkResult,
  VoiceStatusResult,
  VoiceStopResult,
  VoiceVadMode,
  VoiceVadPhase,
} from "../data/host-api";
import {
  createTwoWayVoiceController,
  tryLoadExpoTwoWayAudio,
  type ExpoTwoWayAudioNativeModule,
  type MobilePlatformInfo,
  type MobileVoiceBackend,
  type MobileVoiceCapabilities,
  type MobileVoicePhase,
  type TwoWayVoiceController,
  type TwoWayVoiceSnapshot,
} from "./twoWayVoice";

/** Maximum decoded PCM16 bytes per `voice.sendAudioChunk` RPC frame (matches Rust 128 KiB cap). */
export const MAX_VOICE_PCM_CHUNK_BYTES = 131_072;
export const DEFAULT_VOICE_SAMPLE_RATE_HZ = 16_000;

export type AudioRouteKind = "speaker" | "earpiece" | "bluetooth" | "wired" | "unknown";

export interface DuplexVoiceSnapshot {
  phase: MobileVoicePhase;
  active: boolean;
  starting: boolean;
  isMuted: boolean;
  isCapturePaused: boolean;
  echoCancellationActive: boolean;
  vadMode: VoiceVadMode;
  vadPhase: VoiceVadPhase;
  speechActive: boolean;
  bargeInEnabled: boolean;
  backend: MobileVoiceBackend;
  capabilities: MobileVoiceCapabilities;
  hostSupported: boolean | null;
  hostStatus: VoiceStatusResult | null;
  voiceSessionId: string | null;
  sessionId: string | null;
  tabId: string | null;
  sampleRateHz: number;
  inputLevel: number;
  rms: number;
  audioRoute: AudioRouteKind;
  audioRouteNotice: string | null;
  interruptionReason: "blocked" | "capture_paused" | null;
  chunksSent: number;
  bargeInCount: number;
  latestTranscript: string | null;
  lastError: string | null;
}

export type DuplexVoiceApi = Pick<
  HostApi,
  | "hasVoiceDuplex"
  | "voiceStatus"
  | "voiceStart"
  | "voiceStop"
  | "voiceInterrupt"
  | "voiceSendAudioChunk"
>;

export interface DuplexVoiceTransportOptions {
  api: DuplexVoiceApi | null;
  sessionId: string;
  tabId?: string | null;
  sampleRateHz?: number;
  vadMode?: VoiceVadMode;
  bargeInEnabled?: boolean;
  platform?: MobilePlatformInfo;
  loadNativeModule?: () => ExpoTwoWayAudioNativeModule | null;
  createController?: (options: Parameters<typeof createTwoWayVoiceController>[0]) => TwoWayVoiceController;
  onTranscript?: (transcript: string, isFinal: boolean) => void;
  onBargeIn?: (info: { source: "local_aec" | "host_vad"; level: number }) => void;
  onAudioRouteChange?: (route: AudioRouteKind, notice: string | null) => void;
}

export interface DuplexVoiceTransport {
  getSnapshot(): DuplexVoiceSnapshot;
  subscribe(listener: (snapshot: DuplexVoiceSnapshot) => void): () => void;
  refreshHostStatus(): Promise<VoiceStatusResult | null>;
  start(overrides?: { vadMode?: VoiceVadMode; bargeInEnabled?: boolean; sampleRateHz?: number }): Promise<{
    ok: boolean;
    fallback: boolean;
    reason?: string;
  }>;
  stop(flush?: boolean): Promise<VoiceStopResult | null>;
  interrupt(reason?: string, resumeListening?: boolean): Promise<VoiceInterruptResult | null>;
  sendPcmFrame(pcm: Uint8Array, options?: { isFinal?: boolean; agentSpeaking?: boolean }): Promise<VoiceSendAudioChunkResult | null>;
  toggleMute(): boolean;
  setMuted(muted: boolean): void;
  setVadMode(mode: VoiceVadMode): void;
  playAssistantPcm(pcm: Uint8Array): boolean;
  markAssistantSpeechFinished(): void;
  handleInputVolume(level: number): void;
  handleAudioRouteChange(route: AudioRouteKind, deviceName?: string | null): void;
  destroy(): Promise<void>;
}

/** Encodes a byte slice to standard base64 without requiring Node `Buffer` at runtime. */
export function encodeBytesToBase64(bytes: Uint8Array): string {
  if (bytes.byteLength === 0) return "";
  if (typeof Buffer !== "undefined") {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
  }
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let out = "";
  for (let i = 0; i < bytes.byteLength; i += 3) {
    const a = bytes[i]!;
    const b = i + 1 < bytes.byteLength ? bytes[i + 1]! : 0;
    const c = i + 2 < bytes.byteLength ? bytes[i + 2]! : 0;
    const triple = (a << 16) | (b << 8) | c;
    out += alphabet[(triple >> 18) & 0x3f]!;
    out += alphabet[(triple >> 12) & 0x3f]!;
    out += i + 1 < bytes.byteLength ? alphabet[(triple >> 6) & 0x3f]! : "=";
    out += i + 2 < bytes.byteLength ? alphabet[triple & 0x3f]! : "=";
  }
  return out;
}

/**
 * Splits a PCM16 byte buffer into even-length frames strictly `<= maxChunkBytes`
 * so `voice.sendAudioChunk` always respects Rust's 128 KiB and even-byte invariants.
 */
export function splitPcm16Frames(
  pcm: Uint8Array,
  maxChunkBytes: number = MAX_VOICE_PCM_CHUNK_BYTES,
): Uint8Array[] {
  const evenCap = Math.max(2, Math.floor(Math.min(maxChunkBytes, MAX_VOICE_PCM_CHUNK_BYTES) / 2) * 2);
  const evenLength = Math.floor(pcm.byteLength / 2) * 2;
  if (evenLength === 0) return [];
  if (evenLength <= evenCap) {
    return [pcm.subarray(0, evenLength)];
  }
  const frames: Uint8Array[] = [];
  for (let offset = 0; offset < evenLength; offset += evenCap) {
    frames.push(pcm.subarray(offset, Math.min(offset + evenCap, evenLength)));
  }
  return frames;
}

function routeNoticeFor(route: AudioRouteKind, deviceName?: string | null): string | null {
  const cleanName = deviceName?.trim() || null;
  switch (route) {
    case "bluetooth":
      return cleanName ? `Audio routed to Bluetooth (${cleanName}).` : "Audio routed to Bluetooth headset.";
    case "wired":
      return cleanName ? `Audio routed to wired headset (${cleanName}).` : "Audio routed to wired headset.";
    case "earpiece":
      return "Audio routed to earpiece.";
    case "speaker":
      return null;
    default:
      return null;
  }
}

/**
 * Creates a full-duplex voice transport bridging `TwoWayVoiceController` to `HostApi` `voice.*` RPCs.
 */
export function createDuplexVoiceTransport(options: DuplexVoiceTransportOptions): DuplexVoiceTransport {
  const { api, sessionId } = options;
  const tabId = options.tabId ?? null;
  let sampleRateHz = options.sampleRateHz ?? DEFAULT_VOICE_SAMPLE_RATE_HZ;
  let maxChunkBytes = MAX_VOICE_PCM_CHUNK_BYTES;
  let vadMode: VoiceVadMode = options.vadMode ?? "hands_free";
  let bargeInEnabled = options.bargeInEnabled ?? true;

  let seq = 0;
  let destroyed = false;
  let sendChain: Promise<unknown> = Promise.resolve();
  let currentVoiceSessionId: string | null = null;

  const listeners = new Set<(snapshot: DuplexVoiceSnapshot) => void>();

  const controllerFactory = options.createController ?? createTwoWayVoiceController;
  const controller = controllerFactory({
    platform: options.platform,
    loadNativeModule: options.loadNativeModule ?? tryLoadExpoTwoWayAudio,
    callbacks: {
      onCapturePcm: (pcm) => {
        if (!currentVoiceSessionId || destroyed) return;
        void sendPcmFrame(pcm, {
          agentSpeaking: controller.getSnapshot().phase === "speaking",
        });
      },
      onBargeIn: ({ level }) => {
        options.onBargeIn?.({ source: "local_aec", level });
        if (currentVoiceSessionId && api && !destroyed) {
          void api.voiceInterrupt({
            voiceSessionId: currentVoiceSessionId,
            sessionId,
            reason: "barge_in",
          });
        }
      },
      onAudioInterrupted: (reason) => {
        if (reason === "capture_paused") {
          updateSnapshot({
            interruptionReason: "capture_paused",
            audioRouteNotice: "Microphone capture paused by another audio session.",
          });
        } else if (reason === "capture_resumed") {
          updateSnapshot({
            interruptionReason: null,
            audioRouteNotice: routeNoticeFor(snapshot.audioRoute),
          });
        } else if (reason === "blocked") {
          const activeId = currentVoiceSessionId;
          currentVoiceSessionId = null;
          updateSnapshot({
            active: false,
            starting: false,
            voiceSessionId: null,
            interruptionReason: "blocked",
            lastError: "Audio session interrupted by another app.",
          });
          if (activeId && api) {
            void api.voiceStop({ voiceSessionId: activeId, sessionId, flush: false });
          }
        }
      },
      onStateChange: (ctrlSnap: TwoWayVoiceSnapshot) => {
        updateSnapshot({
          phase: ctrlSnap.phase,
          active: ctrlSnap.enabled && currentVoiceSessionId !== null,
          isMuted: ctrlSnap.isMuted,
          isCapturePaused: ctrlSnap.isCapturePaused,
          echoCancellationActive: ctrlSnap.echoCancellationActive,
          backend: ctrlSnap.backend,
          capabilities: ctrlSnap.capabilities,
          inputLevel: ctrlSnap.inputLevel,
          bargeInCount: ctrlSnap.bargeInCount,
          ...(ctrlSnap.lastError ? { lastError: ctrlSnap.lastError } : {}),
        });
      },
    },
  });

  const initialCtrl = controller.getSnapshot();
  let snapshot: DuplexVoiceSnapshot = {
    phase: initialCtrl.phase,
    active: false,
    starting: false,
    isMuted: initialCtrl.isMuted,
    isCapturePaused: initialCtrl.isCapturePaused,
    echoCancellationActive: initialCtrl.echoCancellationActive,
    vadMode,
    vadPhase: "silence",
    speechActive: false,
    bargeInEnabled,
    backend: initialCtrl.backend,
    capabilities: initialCtrl.capabilities,
    hostSupported: api ? null : false,
    hostStatus: null,
    voiceSessionId: null,
    sessionId,
    tabId,
    sampleRateHz,
    inputLevel: 0,
    rms: 0,
    audioRoute: "speaker",
    audioRouteNotice: null,
    interruptionReason: null,
    chunksSent: 0,
    bargeInCount: 0,
    latestTranscript: null,
    lastError: null,
  };

  function updateSnapshot(patch: Partial<DuplexVoiceSnapshot>): void {
    snapshot = { ...snapshot, ...patch };
    for (const listener of [...listeners]) {
      listener(snapshot);
    }
  }

  async function refreshHostStatus(): Promise<VoiceStatusResult | null> {
    if (!api || destroyed) {
      updateSnapshot({ hostSupported: false, hostStatus: null });
      return null;
    }
    try {
      const supported = await api.hasVoiceDuplex();
      if (!supported) {
        updateSnapshot({ hostSupported: false, hostStatus: null });
        return null;
      }
      const status = await api.voiceStatus({ sessionId });
      maxChunkBytes = Math.min(MAX_VOICE_PCM_CHUNK_BYTES, Math.max(2, status.maxChunkBytes || MAX_VOICE_PCM_CHUNK_BYTES));
      updateSnapshot({
        hostSupported: true,
        hostStatus: status,
        sampleRateHz: status.sampleRateHz || sampleRateHz,
      });
      return status;
    } catch (error) {
      updateSnapshot({
        lastError: error instanceof Error ? error.message : "Could not check host voice status.",
      });
      return null;
    }
  }

  async function start(overrides?: {
    vadMode?: VoiceVadMode;
    bargeInEnabled?: boolean;
    sampleRateHz?: number;
  }): Promise<{ ok: boolean; fallback: boolean; reason?: string }> {
    if (destroyed) {
      return { ok: false, fallback: true, reason: "Voice transport has been destroyed." };
    }
    if (!api) {
      const reason = "Connect to a host computer to use full-duplex voice mode.";
      updateSnapshot({ lastError: reason, hostSupported: false });
      return { ok: false, fallback: true, reason };
    }
    if (snapshot.active && currentVoiceSessionId) {
      return { ok: true, fallback: !snapshot.capabilities.hasTwoWayAudio };
    }

    if (overrides?.vadMode) vadMode = overrides.vadMode;
    if (overrides?.bargeInEnabled !== undefined) bargeInEnabled = overrides.bargeInEnabled;
    if (overrides?.sampleRateHz) sampleRateHz = overrides.sampleRateHz;

    updateSnapshot({ starting: true, lastError: null, vadMode, bargeInEnabled, sampleRateHz });

    const supported = await api.hasVoiceDuplex().catch(() => false);
    if (!supported) {
      const reason = "Update TerminalX on this computer to use full-duplex voice mode.";
      updateSnapshot({ starting: false, hostSupported: false, lastError: reason });
      return { ok: false, fallback: true, reason };
    }

    const hostStart = await api.voiceStart({
      sessionId,
      ...(tabId ? { tabId } : {}),
      sampleRateHz,
      bargeInEnabled,
      vadMode,
    });

    if (!hostStart.ok) {
      updateSnapshot({
        starting: false,
        hostSupported: true,
        lastError: hostStart.message,
      });
      return { ok: false, fallback: false, reason: hostStart.message };
    }

    currentVoiceSessionId = hostStart.value.voiceSessionId;
    sampleRateHz = hostStart.value.sampleRateHz;
    maxChunkBytes = Math.min(
      MAX_VOICE_PCM_CHUNK_BYTES,
      Math.max(2, hostStart.value.maxChunkBytes || MAX_VOICE_PCM_CHUNK_BYTES),
    );
    seq = 0;

    const localStart = await controller.start();
    if (!localStart.ok) {
      const activeId = currentVoiceSessionId;
      currentVoiceSessionId = null;
      await api.voiceStop({ voiceSessionId: activeId, sessionId, flush: false }).catch(() => undefined);
      updateSnapshot({
        starting: false,
        active: false,
        voiceSessionId: null,
        lastError: localStart.reason ?? "Could not start microphone capture.",
      });
      return localStart;
    }

    updateSnapshot({
      starting: false,
      active: true,
      hostSupported: true,
      voiceSessionId: currentVoiceSessionId,
      phase: "listening",
      sampleRateHz,
      vadMode: hostStart.value.vadMode,
      bargeInEnabled: hostStart.value.bargeInEnabled,
      interruptionReason: null,
      lastError: null,
    });
    return { ok: true, fallback: localStart.fallback, reason: localStart.reason };
  }

  async function sendPcmFrame(
    pcm: Uint8Array,
    frameOptions: { isFinal?: boolean; agentSpeaking?: boolean } = {},
  ): Promise<VoiceSendAudioChunkResult | null> {
    const activeVoiceId = currentVoiceSessionId;
    if (!api || !activeVoiceId || destroyed) return null;

    const frames = splitPcm16Frames(pcm, maxChunkBytes);
    if (frames.length === 0) return null;

    const task = sendChain.catch(() => undefined).then(async (): Promise<VoiceSendAudioChunkResult | null> => {
      let latest: VoiceSendAudioChunkResult | null = null;
      for (let i = 0; i < frames.length; i += 1) {
        if (destroyed || currentVoiceSessionId !== activeVoiceId) return latest;
        const frame = frames[i]!;
        const chunkSeq = ++seq;
        const isLast = i === frames.length - 1;
        const result = await api.voiceSendAudioChunk({
          voiceSessionId: activeVoiceId,
          seq: chunkSeq,
          pcm16Base64: encodeBytesToBase64(frame),
          sampleRateHz,
          ...(isLast && frameOptions.isFinal !== undefined ? { isFinal: frameOptions.isFinal } : {}),
          ...(frameOptions.agentSpeaking !== undefined ? { agentSpeaking: frameOptions.agentSpeaking } : {}),
        });
        if (!result.ok) {
          updateSnapshot({ lastError: result.message });
          return latest;
        }
        latest = result.value;
        if (result.value.bargeInDetected) {
          controller.interrupt(false);
          options.onBargeIn?.({ source: "host_vad", level: result.value.rms });
        } else if (result.value.utteranceEnded) {
          controller.markProcessing();
        }
        if (result.value.transcript) {
          options.onTranscript?.(result.value.transcript, result.value.utteranceEnded);
        }
        updateSnapshot({
          phase: result.value.state,
          vadPhase: result.value.vadPhase,
          speechActive: result.value.speechActive,
          rms: result.value.rms,
          chunksSent: snapshot.chunksSent + 1,
          ...(result.value.transcript ? { latestTranscript: result.value.transcript } : {}),
        });
      }
      return latest;
    });

    sendChain = task.catch(() => undefined);
    return task;
  }

  async function interrupt(
    reason = "user_interrupt",
    resumeListening = false,
  ): Promise<VoiceInterruptResult | null> {
    controller.interrupt(resumeListening);
    if (!api || !currentVoiceSessionId || destroyed) return null;
    const result = await api.voiceInterrupt({
      voiceSessionId: currentVoiceSessionId,
      sessionId,
      reason,
    });
    if (!result.ok) {
      updateSnapshot({ lastError: result.message });
      return null;
    }
    updateSnapshot({
      phase: resumeListening ? "listening" : result.value.state,
    });
    return result.value;
  }

  async function stop(flush = true): Promise<VoiceStopResult | null> {
    const activeVoiceId = currentVoiceSessionId;
    currentVoiceSessionId = null;
    await controller.stop();

    let stopResult: VoiceStopResult | null = null;
    if (api && activeVoiceId) {
      const result = await api.voiceStop({
        voiceSessionId: activeVoiceId,
        sessionId,
        flush,
      });
      if (result.ok) {
        stopResult = result.value;
        if (result.value.finalTranscript) {
          options.onTranscript?.(result.value.finalTranscript, true);
        }
      } else {
        updateSnapshot({ lastError: result.message });
      }
    }

    updateSnapshot({
      active: false,
      starting: false,
      voiceSessionId: null,
      phase: "idle",
      vadPhase: "silence",
      speechActive: false,
      inputLevel: 0,
      rms: 0,
      ...(stopResult?.finalTranscript ? { latestTranscript: stopResult.finalTranscript } : {}),
    });
    return stopResult;
  }

  function handleAudioRouteChange(route: AudioRouteKind, deviceName?: string | null): void {
    const notice = routeNoticeFor(route, deviceName);
    updateSnapshot({ audioRoute: route, audioRouteNotice: notice });
    options.onAudioRouteChange?.(route, notice);
  }

  async function destroy(): Promise<void> {
    if (destroyed) return;
    await stop(false);
    destroyed = true;
    await controller.destroy();
    listeners.clear();
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    refreshHostStatus,
    start,
    stop,
    interrupt,
    sendPcmFrame,
    toggleMute: () => controller.toggleMute(),
    setMuted: (muted) => controller.setMuted(muted),
    setVadMode(mode) {
      vadMode = mode;
      updateSnapshot({ vadMode: mode });
    },
    playAssistantPcm: (pcm) => controller.playAssistantPcm(pcm),
    markAssistantSpeechFinished: () => controller.markAssistantSpeechFinished(),
    handleInputVolume: (level) => controller.handleInputVolume(level),
    handleAudioRouteChange,
    destroy,
  };
}

/**
 * React hook wrapping `createDuplexVoiceTransport` with automatic unmount cleanup.
 */
export function useDuplexVoiceTransport(options: DuplexVoiceTransportOptions) {
  const transportRef = useRef<DuplexVoiceTransport | null>(null);
  const keyRef = useRef<string>("");
  const currentKey = `${options.sessionId}:${options.tabId ?? ""}`;

  if (!transportRef.current || keyRef.current !== currentKey) {
    if (transportRef.current) {
      void transportRef.current.destroy();
    }
    keyRef.current = currentKey;
    transportRef.current = createDuplexVoiceTransport(options);
  }

  const transport = transportRef.current;
  const [snapshot, setSnapshot] = useState<DuplexVoiceSnapshot>(() => transport.getSnapshot());

  useEffect(() => {
    setSnapshot(transport.getSnapshot());
    const unsubscribe = transport.subscribe(setSnapshot);
    return () => {
      unsubscribe();
      void transport.destroy();
    };
  }, [transport]);

  const start = useCallback(
    (overrides?: { vadMode?: VoiceVadMode; bargeInEnabled?: boolean; sampleRateHz?: number }) =>
      transport.start(overrides),
    [transport],
  );
  const stop = useCallback((flush?: boolean) => transport.stop(flush), [transport]);
  const interrupt = useCallback(
    (reason?: string, resumeListening?: boolean) => transport.interrupt(reason, resumeListening),
    [transport],
  );
  const toggleMute = useCallback(() => transport.toggleMute(), [transport]);
  const setVadMode = useCallback((mode: VoiceVadMode) => transport.setVadMode(mode), [transport]);
  const refreshHostStatus = useCallback(() => transport.refreshHostStatus(), [transport]);

  return {
    snapshot,
    transport,
    start,
    stop,
    interrupt,
    toggleMute,
    setVadMode,
    refreshHostStatus,
  };
}
