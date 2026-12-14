/**
 * PRO-642: Per-message Read Aloud (TTS) state machine & `useReadAloud` hook.
 *
 * Supports:
 * - Host `voice.ttsSynthesize` (when `voiceDuplex: 1` is advertised) for both
 *   bounded host audio (`audioBase64`/`audioMime`) and pre-chunked speech timing
 * - Graceful on-device TTS fallback (`expo-speech` / Web `speechSynthesis` /
 *   injected adapter) when host audio is unavailable or host is offline
 * - Elapsed & estimated duration progress tracking, pause/resume, stop, and clean teardown
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { HostApi, VoiceTtsChunk } from "../data/host-api";

export type ReadAloudState = "idle" | "loading" | "playing" | "paused" | "error";
export type ReadAloudSource = "host_audio" | "host_chunks_device_tts" | "local_device_tts" | null;

export interface ReadAloudSnapshot {
  state: ReadAloudState;
  messageId: string | null;
  spokenText: string;
  source: ReadAloudSource;
  engine: string | null;
  truncated: boolean;
  rate: number;
  voiceId: string | null;
  chunks: VoiceTtsChunk[];
  currentChunkIndex: number;
  elapsedMs: number;
  estimatedDurationMs: number;
  /** Clamped playback progress in `[0, 1]`. */
  progress: number;
  error: string | null;
}

export interface SpeechSpeakOptions {
  rate?: number;
  voiceId?: string | null;
  onStart?: () => void;
  onDone?: () => void;
  onStopped?: () => void;
  onError?: (error: unknown) => void;
}

/** Minimal pluggable on-device TTS adapter (wraps `expo-speech` or Web `speechSynthesis`). */
export interface DeviceSpeechAdapter {
  speak(text: string, options?: SpeechSpeakOptions): void;
  stop(): Promise<void> | void;
  pause?: () => Promise<void> | void;
  resume?: () => Promise<void> | void;
}

/** Optional pluggable host audio playback adapter for base64 WAV/audio buffers. */
export interface HostAudioPlayerAdapter {
  playBase64(params: {
    audioBase64: string;
    audioMime: string;
    rate: number;
    onDone?: () => void;
    onError?: (error: unknown) => void;
  }): Promise<void> | void;
  pause?: () => Promise<void> | void;
  resume?: () => Promise<void> | void;
  stop(): Promise<void> | void;
}

export type ReadAloudHostApi = Pick<HostApi, "hasVoiceDuplex" | "voiceTtsSynthesize">;

export interface ReadAloudOptions {
  api?: ReadAloudHostApi | null;
  speechAdapter?: DeviceSpeechAdapter | null;
  audioPlayer?: HostAudioPlayerAdapter | null;
  defaultRate?: number;
  voiceId?: string | null;
  /** Interval in ms for updating `elapsedMs` & `progress` while playing (default 200ms). */
  tickMs?: number;
  now?: () => number;
}

export interface ReadAloudPlayOptions {
  rate?: number;
  voiceId?: string | null;
  preferHostAudio?: boolean;
}

export interface ReadAloudController {
  getSnapshot(): ReadAloudSnapshot;
  subscribe(listener: (snapshot: ReadAloudSnapshot) => void): () => void;
  play(messageId: string, text: string, options?: ReadAloudPlayOptions): Promise<boolean>;
  pause(): Promise<void>;
  resume(): Promise<void>;
  togglePause(): Promise<void>;
  stop(): Promise<void>;
  setRate(rate: number): void;
  destroy(): Promise<void>;
}

const DEFAULT_RATE = 1.0;
const MIN_RATE = 0.5;
const MAX_RATE = 2.0;
const DEFAULT_TICK_MS = 200;
const DEFAULT_CHUNK_CHARS = 260;
const MAX_LOCAL_SPOKEN_CHARS = 8_000;
const BASE_WORDS_PER_MINUTE = 165;

function clampRate(rate: number | undefined): number {
  if (typeof rate !== "number" || !Number.isFinite(rate)) return DEFAULT_RATE;
  return Math.max(MIN_RATE, Math.min(MAX_RATE, rate));
}

/**
 * Strips markdown formatting, fenced code block markers, and raw URLs into
 * clean natural spoken text for on-device Read Aloud fallback.
 */
export function stripMarkdownForSpeech(markdown: string): string {
  const cleaned = markdown
    .replace(/```[\s\S]*?```/g, " Code block omitted. ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^>\s?/gm, "")
    .replace(/^[-*+]\s+/gm, "")
    .replace(/^\d+\.\s+/gm, "")
    .replace(/(\*\*|__|\*|_|~~)/g, "")
    .replace(/https?:\/\/\S+/g, "link")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned;
}

/** Estimates speech duration in ms from word count and playback rate. */
export function estimateSpeechDurationMs(text: string, rate: number = DEFAULT_RATE): number {
  const words = text.trim().split(/\s+/).filter(Boolean).length;
  if (words === 0) return 0;
  const effectiveWpm = BASE_WORDS_PER_MINUTE * clampRate(rate);
  return Math.max(600, Math.round((words / effectiveWpm) * 60_000));
}

/** Splits spoken text into sentence-aligned chunks with cumulative `startMs` / `durationMs`. */
export function buildLocalSpeechChunks(
  rawText: string,
  rate: number = DEFAULT_RATE,
  maxChunkChars: number = DEFAULT_CHUNK_CHARS,
): { spokenText: string; truncated: boolean; chunks: VoiceTtsChunk[]; totalEstimatedDurationMs: number } {
  const cleaned = stripMarkdownForSpeech(rawText);
  const truncated = cleaned.length > MAX_LOCAL_SPOKEN_CHARS;
  const spokenText = truncated ? cleaned.slice(0, MAX_LOCAL_SPOKEN_CHARS).trimEnd() : cleaned;
  if (!spokenText) {
    return { spokenText: "", truncated: false, chunks: [], totalEstimatedDurationMs: 0 };
  }

  const sentences = spokenText.split(/(?<=[.!?])\s+/).filter(Boolean);
  const grouped: string[] = [];
  let current = "";
  for (const sentence of sentences) {
    if (!current) {
      current = sentence;
    } else if (current.length + 1 + sentence.length <= maxChunkChars) {
      current = `${current} ${sentence}`;
    } else {
      grouped.push(current);
      current = sentence;
    }
  }
  if (current) grouped.push(current);

  const chunks: VoiceTtsChunk[] = [];
  let startMs = 0;
  for (let i = 0; i < grouped.length; i += 1) {
    const chunkText = grouped[i]!;
    const durationMs = estimateSpeechDurationMs(chunkText, rate);
    chunks.push({ index: i, text: chunkText, startMs, durationMs });
    startMs += durationMs;
  }

  return {
    spokenText,
    truncated,
    chunks,
    totalEstimatedDurationMs: startMs,
  };
}

/**
 * Lazily resolves an on-device TTS adapter (`expo-speech` or browser `speechSynthesis`)
 * without throwing in Expo Go, Node, or Vitest.
 */
export function tryLoadDeviceSpeechAdapter(): DeviceSpeechAdapter | null {
  try {
    const maybeRequire = (globalThis as { require?: (id: string) => unknown }).require;
    if (typeof maybeRequire === "function") {
      const mod = maybeRequire("expo-speech") as {
        speak?: (text: string, opts?: Record<string, unknown>) => void;
        stop?: () => Promise<void>;
        pause?: () => Promise<void>;
        resume?: () => Promise<void>;
      } | null;
      if (mod && typeof mod.speak === "function" && typeof mod.stop === "function") {
        return {
          speak(text, opts) {
            mod.speak!(text, {
              ...(opts?.rate !== undefined ? { rate: opts.rate } : {}),
              ...(opts?.voiceId ? { voice: opts.voiceId } : {}),
              onStart: opts?.onStart,
              onDone: opts?.onDone,
              onStopped: opts?.onStopped,
              onError: opts?.onError,
            });
          },
          stop: () => mod.stop!(),
          ...(typeof mod.pause === "function" ? { pause: () => mod.pause!() } : {}),
          ...(typeof mod.resume === "function" ? { resume: () => mod.resume!() } : {}),
        };
      }
    }
  } catch {
    // Fall through to Web Speech API check.
  }

  const webSpeech = (globalThis as {
    speechSynthesis?: {
      speak(utterance: unknown): void;
      cancel(): void;
      pause?: () => void;
      resume?: () => void;
    };
    SpeechSynthesisUtterance?: new (text: string) => {
      rate: number;
      onstart: (() => void) | null;
      onend: (() => void) | null;
      onerror: ((err: unknown) => void) | null;
    };
  });

  if (webSpeech.speechSynthesis && webSpeech.SpeechSynthesisUtterance) {
    const synth = webSpeech.speechSynthesis;
    const Utterance = webSpeech.SpeechSynthesisUtterance;
    return {
      speak(text, opts) {
        const utterance = new Utterance(text);
        utterance.rate = clampRate(opts?.rate);
        utterance.onstart = () => opts?.onStart?.();
        utterance.onend = () => opts?.onDone?.();
        utterance.onerror = (err) => opts?.onError?.(err);
        synth.speak(utterance);
      },
      stop() {
        synth.cancel();
      },
      ...(typeof synth.pause === "function" ? { pause: () => synth.pause!() } : {}),
      ...(typeof synth.resume === "function" ? { resume: () => synth.resume!() } : {}),
    };
  }

  return null;
}

/**
 * Whether any local TTS playback path is available on this device (native
 * `expo-speech`, Web `speechSynthesis`, an injected `speechAdapter`, or a
 * native `audioPlayer` for host-synthesized audio). When false (e.g. iOS/Android
 * without a local speech model installed), Read Aloud controls should be hidden.
 */
export function hasLocalTtsSupport(
  options: Pick<ReadAloudOptions, "speechAdapter" | "audioPlayer"> = {},
): boolean {
  if (options.audioPlayer) return true;
  const speech =
    options.speechAdapter !== undefined ? options.speechAdapter : tryLoadDeviceSpeechAdapter();
  return speech !== null;
}

const INITIAL_SNAPSHOT: ReadAloudSnapshot = {
  state: "idle",
  messageId: null,
  spokenText: "",
  source: null,
  engine: null,
  truncated: false,
  rate: DEFAULT_RATE,
  voiceId: null,
  chunks: [],
  currentChunkIndex: 0,
  elapsedMs: 0,
  estimatedDurationMs: 0,
  progress: 0,
  error: null,
};

/**
 * Creates a per-message Read Aloud TTS state machine supporting host `voice.ttsSynthesize`
 * and automatic on-device speech synthesis fallback.
 */
export function createReadAloudController(options: ReadAloudOptions = {}): ReadAloudController {
  const api = options.api ?? null;
  const resolveSpeech = () =>
    options.speechAdapter !== undefined ? options.speechAdapter : tryLoadDeviceSpeechAdapter();
  const audioPlayer = options.audioPlayer ?? null;
  const tickMs = Math.max(50, options.tickMs ?? DEFAULT_TICK_MS);
  const now = options.now ?? Date.now;

  let snapshot: ReadAloudSnapshot = {
    ...INITIAL_SNAPSHOT,
    rate: clampRate(options.defaultRate),
    voiceId: options.voiceId ?? null,
  };

  const listeners = new Set<(next: ReadAloudSnapshot) => void>();
  let generation = 0;
  let destroyed = false;
  let timer: ReturnType<typeof setInterval> | null = null;
  let segmentStartedAtMs = 0;
  let accumulatedElapsedMs = 0;

  function update(patch: Partial<ReadAloudSnapshot>): void {
    const nextElapsed = patch.elapsedMs ?? snapshot.elapsedMs;
    const nextDuration = patch.estimatedDurationMs ?? snapshot.estimatedDurationMs;
    const progress =
      nextDuration > 0 ? Math.max(0, Math.min(1, nextElapsed / nextDuration)) : 0;
    snapshot = { ...snapshot, ...patch, progress };
    for (const listener of [...listeners]) {
      listener(snapshot);
    }
  }

  function clearTimer(): void {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  }

  function startProgressTimer(runGen: number): void {
    clearTimer();
    segmentStartedAtMs = now();
    timer = setInterval(() => {
      if (destroyed || generation !== runGen || snapshot.state !== "playing") {
        clearTimer();
        return;
      }
      const elapsed = accumulatedElapsedMs + Math.max(0, now() - segmentStartedAtMs);
      const clamped =
        snapshot.estimatedDurationMs > 0
          ? Math.min(elapsed, snapshot.estimatedDurationMs)
          : elapsed;
      update({ elapsedMs: clamped });
    }, tickMs);
  }

  async function stopBackends(): Promise<void> {
    clearTimer();
    try {
      await audioPlayer?.stop();
    } catch {
      // Ignore audio player teardown errors.
    }
    try {
      await resolveSpeech()?.stop();
    } catch {
      // Ignore speech synthesizer teardown errors.
    }
  }

  function finishRun(runGen: number): void {
    if (destroyed || generation !== runGen) return;
    clearTimer();
    accumulatedElapsedMs = 0;
    update({
      state: "idle",
      messageId: null,
      elapsedMs: 0,
      currentChunkIndex: 0,
      error: null,
    });
  }

  function failRun(runGen: number, message: string): void {
    if (destroyed || generation !== runGen) return;
    clearTimer();
    update({ state: "error", error: message });
  }

  function speakChunkAt(
    runGen: number,
    chunks: readonly VoiceTtsChunk[],
    index: number,
    rate: number,
    voiceId: string | null,
  ): void {
    if (destroyed || generation !== runGen) return;
    if (index >= chunks.length) {
      finishRun(runGen);
      return;
    }
    const speech = resolveSpeech();
    if (!speech) {
      failRun(runGen, "Speech synthesis is unavailable on this device.");
      return;
    }
    const chunk = chunks[index]!;
    accumulatedElapsedMs = chunk.startMs;
    update({
      state: "playing",
      currentChunkIndex: index,
      elapsedMs: chunk.startMs,
      error: null,
    });
    startProgressTimer(runGen);

    speech.speak(chunk.text, {
      rate,
      voiceId,
      onDone: () => {
        if (destroyed || generation !== runGen || snapshot.state !== "playing") return;
        speakChunkAt(runGen, chunks, index + 1, rate, voiceId);
      },
      onError: () => {
        failRun(runGen, "Could not play speech on this device.");
      },
    });
  }

  async function play(
    messageId: string,
    text: string,
    playOptions: ReadAloudPlayOptions = {},
  ): Promise<boolean> {
    if (destroyed) return false;
    const rate = clampRate(playOptions.rate ?? snapshot.rate);
    const voiceId = playOptions.voiceId !== undefined ? playOptions.voiceId : snapshot.voiceId;

    const runGen = ++generation;
    await stopBackends();
    accumulatedElapsedMs = 0;

    if (!text.trim()) {
      update({
        ...INITIAL_SNAPSHOT,
        rate,
        voiceId,
        state: "error",
        messageId,
        error: "Nothing to read aloud in this message.",
      });
      return false;
    }

    update({
      state: "loading",
      messageId,
      rate,
      voiceId,
      elapsedMs: 0,
      estimatedDurationMs: 0,
      chunks: [],
      currentChunkIndex: 0,
      error: null,
    });

    // 1. Try host `voice.ttsSynthesize` when available
    let usedHost = false;
    if (api) {
      try {
        const supported = await api.hasVoiceDuplex();
        if (destroyed || generation !== runGen) return false;
        if (supported) {
          const synth = await api.voiceTtsSynthesize({
            text,
            rate,
            ...(voiceId ? { voiceId } : {}),
            preferAudio: playOptions.preferHostAudio ?? (audioPlayer !== null),
          });
          if (destroyed || generation !== runGen) return false;
          if (synth.ok) {
            usedHost = true;
            const res = synth.value;
            if (res.fallbackMode === "host_audio" && res.audioBase64 && res.audioMime && audioPlayer) {
              update({
                state: "playing",
                messageId,
                spokenText: res.spokenText,
                source: "host_audio",
                engine: res.engine,
                truncated: res.truncated,
                chunks: res.chunks,
                currentChunkIndex: 0,
                elapsedMs: 0,
                estimatedDurationMs: res.totalEstimatedDurationMs,
                error: null,
              });
              startProgressTimer(runGen);
              await audioPlayer.playBase64({
                audioBase64: res.audioBase64,
                audioMime: res.audioMime,
                rate,
                onDone: () => finishRun(runGen),
                onError: () => failRun(runGen, "Could not play synthesized host audio."),
              });
              return true;
            }

            const chunks =
              res.chunks.length > 0
                ? res.chunks
                : buildLocalSpeechChunks(res.spokenText || text, rate).chunks;
            if (chunks.length === 0) {
              failRun(runGen, "Nothing speakable was returned for this message.");
              return false;
            }
            update({
              spokenText: res.spokenText,
              source: "host_chunks_device_tts",
              engine: res.engine,
              truncated: res.truncated,
              chunks,
              estimatedDurationMs:
                res.totalEstimatedDurationMs ||
                chunks.reduce((sum, c) => sum + c.durationMs, 0),
            });
            speakChunkAt(runGen, chunks, 0, rate, voiceId);
            return snapshot.state === "playing";
          }
        }
      } catch {
        // Fall through seamlessly to local on-device TTS fallback.
      }
    }

    if (destroyed || generation !== runGen) return false;

    // 2. On-device speech synthesis fallback
    if (!usedHost) {
      const local = buildLocalSpeechChunks(text, rate);
      if (local.chunks.length === 0) {
        failRun(runGen, "Nothing speakable was found in this message.");
        return false;
      }
      update({
        spokenText: local.spokenText,
        source: "local_device_tts",
        engine: "device_tts",
        truncated: local.truncated,
        chunks: local.chunks,
        estimatedDurationMs: local.totalEstimatedDurationMs,
      });
      speakChunkAt(runGen, local.chunks, 0, rate, voiceId);
      return snapshot.state === "playing";
    }

    return false;
  }

  async function pause(): Promise<void> {
    if (destroyed || snapshot.state !== "playing") return;
    clearTimer();
    accumulatedElapsedMs = snapshot.elapsedMs;
    if (snapshot.source === "host_audio" && audioPlayer?.pause) {
      await audioPlayer.pause();
    } else {
      const speech = resolveSpeech();
      if (speech?.pause) {
        await speech.pause();
      } else {
        // Platforms without native pause stop current utterance and resume from current chunk.
        await speech?.stop();
      }
    }
    update({ state: "paused" });
  }

  async function resume(): Promise<void> {
    if (destroyed || snapshot.state !== "paused") return;
    const runGen = generation;
    if (snapshot.source === "host_audio" && audioPlayer?.resume) {
      update({ state: "playing" });
      startProgressTimer(runGen);
      await audioPlayer.resume();
      return;
    }
    const speech = resolveSpeech();
    if (speech?.resume) {
      update({ state: "playing" });
      startProgressTimer(runGen);
      await speech.resume();
      return;
    }
    // Replay cleanly from the current chunk when native resume is unavailable.
    speakChunkAt(runGen, snapshot.chunks, snapshot.currentChunkIndex, snapshot.rate, snapshot.voiceId);
  }

  async function togglePause(): Promise<void> {
    if (snapshot.state === "playing") {
      await pause();
    } else if (snapshot.state === "paused") {
      await resume();
    }
  }

  async function stop(): Promise<void> {
    generation += 1;
    await stopBackends();
    accumulatedElapsedMs = 0;
    update({
      ...INITIAL_SNAPSHOT,
      rate: snapshot.rate,
      voiceId: snapshot.voiceId,
    });
  }

  function setRate(rate: number): void {
    update({ rate: clampRate(rate) });
  }

  async function destroy(): Promise<void> {
    if (destroyed) return;
    destroyed = true;
    generation += 1;
    await stopBackends();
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
    play,
    pause,
    resume,
    togglePause,
    stop,
    setRate,
    destroy,
  };
}

/**
 * React hook exposing per-message Read Aloud TTS playback and teardown on unmount.
 */
export function useReadAloud(options: ReadAloudOptions = {}) {
  const controllerRef = useRef<ReadAloudController | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = createReadAloudController(options);
  }
  const controller = controllerRef.current;
  const [snapshot, setSnapshot] = useState<ReadAloudSnapshot>(() => controller.getSnapshot());

  useEffect(() => {
    const unsubscribe = controller.subscribe(setSnapshot);
    return () => {
      unsubscribe();
      void controller.destroy();
    };
  }, [controller]);

  const play = useCallback(
    (messageId: string, text: string, playOptions?: ReadAloudPlayOptions) =>
      controller.play(messageId, text, playOptions),
    [controller],
  );
  const pause = useCallback(() => controller.pause(), [controller]);
  const resume = useCallback(() => controller.resume(), [controller]);
  const togglePause = useCallback(() => controller.togglePause(), [controller]);
  const stop = useCallback(() => controller.stop(), [controller]);
  const setRate = useCallback((rate: number) => controller.setRate(rate), [controller]);

  const canReadAloud = hasLocalTtsSupport({
    speechAdapter: options.speechAdapter,
    audioPlayer: options.audioPlayer,
  });

  return {
    snapshot,
    state: snapshot.state,
    activeMessageId: snapshot.messageId,
    isPlaying: snapshot.state === "playing",
    isPaused: snapshot.state === "paused",
    progress: snapshot.progress,
    canReadAloud,
    play,
    pause,
    resume,
    togglePause,
    stop,
    setRate,
  };
}
