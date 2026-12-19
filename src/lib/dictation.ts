import { useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { appWindow } from "./appWindow";
import type { DictationContext } from "./dictationContext";
import { isTranscriptionInputSaving } from "./transcriptionInput";
import { applyFinal, applyPartial, EMPTY_BUFFER, spokenText, rawSpokenText, type DictationBuffer, type DictationPart } from "./dictationText";

export const OTHER_WINDOW_DICTATION_ERROR = "Dictation is already active in another window.";

/**
 * Dictation into the composer. The Rust side owns the microphone and Apple's
 * on-device recogniser; this store mirrors its state and carries the text to
 * whichever composer is listening. One dictation at a time.
 *
 * The store folds the recogniser's results together itself and publishes the
 * whole of what has been heard, not the newest piece of it. A composer can
 * then rebuild its draft from scratch on every change, so a render that is
 * dropped, coalesced, or arrives late costs a moment rather than a phrase.
 */
export type DictationPhase = "idle" | "starting" | "listening" | "finishing";

export interface DictationState {
  phase: DictationPhase;
  /**
   * Everything recognised in this dictation so far, as one string. It survives
   * the end of the dictation and is cleared when the next one starts, so a
   * final result that lands in the same tick as the stop is never missed.
   */
  text: string;
  /** Raw stream paired with text, for ownership after a user edit. */
  raw?: string;
  /** Known utterance boundaries for edit ownership, including settled parts. */
  parts?: readonly DictationPart[];
  /** Which dictation this is. A composer follows only the one it started. */
  session: number;
  /** Which composer (tab id) the text belongs to. */
  target: string | null;
  error: string | null;
  /** The privacy pane that can resolve the current permission error. */
  settings: "microphone" | "speechRecognition" | null;
  available: boolean | null;
  /** Human name of the engine dictation will use, for the mic tooltip. */
  engine: string;
  /**
   * Whether words appear while the reader speaks. False for a local model
   * that cannot stream (or whose stream would not start): its words all
   * arrive when the reader stops, and the listening row says so.
   */
  live: boolean;
  /** Live normalized microphone RMS level (0..1) while dictating, or 0 when unavailable. */
  level: number;
  /** Elapsed dictation time in whole seconds while active. */
  elapsedSec: number;
  /** Non-null when another TerminalX window currently owns the active dictation. */
  externalWindow: string | null;
}

type DictationBackend = "unknown" | "native" | "web-speech" | "none";

interface SpeechRecognitionAlternativeLike {
  transcript: string;
}

interface SpeechRecognitionResultLike {
  readonly isFinal: boolean;
  readonly length: number;
  [index: number]: SpeechRecognitionAlternativeLike | undefined;
}

interface SpeechRecognitionResultListLike {
  readonly length: number;
  [index: number]: SpeechRecognitionResultLike | undefined;
}

interface SpeechRecognitionEventLike {
  readonly resultIndex: number;
  readonly results: SpeechRecognitionResultListLike;
}

interface SpeechRecognitionErrorEventLike {
  readonly error: string;
  readonly message?: string;
}

interface SpeechRecognitionLike {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onstart: (() => void) | null;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: ((event: SpeechRecognitionErrorEventLike) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

function getWebSpeechCtor(): SpeechRecognitionCtor | null {
  if (typeof window === "undefined") return null;
  const win = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return win.SpeechRecognition ?? win.webkitSpeechRecognition ?? null;
}

export function formatDictationElapsed(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

let state: DictationState = {
  phase: "idle",
  text: "",
  session: 0,
  target: null,
  error: null,
  settings: null,
  available: null,
  engine: "Apple",
  live: true,
  level: 0,
  elapsedSec: 0,
  externalWindow: null,
};
let backend: DictationBackend = "unknown";
let activeWebRecognition: SpeechRecognitionLike | null = null;
let elapsedTimer: ReturnType<typeof setInterval> | null = null;
let elapsedStartedAt = 0;
let levelRaf: number | null = null;
let levelStream: MediaStream | null = null;
let levelAudioContext: AudioContext | null = null;
/** The segments behind `state.text`; see `./dictationText`. */
let buffer: DictationBuffer = EMPTY_BUFFER;
const listeners = new Set<() => void>();
const __subscribe_listeners = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
function set(patch: Partial<DictationState>) {
  state = { ...state, ...patch };
  for (const l of listeners) l();
}

export function useDictation(): DictationState {
  return useSyncExternalStore(
    __subscribe_listeners,
    () => state,
    () => state,
  );
}

interface DictationEvent {
  kind: "partial" | "final" | "error" | "stopped" | "listening" | "transcribing";
  text?: string;
  raw?: string;
  message?: string;
  settings?: "microphone" | "speechRecognition";
  /** Stable identity derived from Apple's transcription segment timestamps; 0 throughout a local model's dictation. */
  segment?: number;
  /** On `listening`: whether words will appear while the reader speaks. */
  live?: boolean;
  /** Originating Tauri window label for multi-window event isolation. */
  window?: string;
}

/**
 * Every event, into the app log. Dictation goes wrong in the field — a
 * recogniser that stops sending, a segment that arrives in a shape nobody
 * expected — so the reader's log has to show what the webview was actually
 * handed, next to what Rust says it emitted.
 */
function trace(e: DictationEvent) {
  const text = e.text ?? "";
  const segment = e.segment == null ? "" : ` segment=${e.segment}`;
  const detail = e.kind === "error" ? ` ${e.message ?? ""}` : e.kind === "listening" ? ` live=${e.live !== false}` : `${segment} len=${text.length}`;
  void invoke("frontend_log", { level: "debug", message: `dictation ${e.kind}${detail}` }).catch(() => {});
}

/** The start in flight: the microphone is open (or the start has failed) once it settles. */
let opening: Promise<void> | null = null;
/** A cancel/stop currently waiting on the native backend to close. */
let pendingStop: Promise<void> | null = null;
/** A stop was asked for and has not finished. */
let stopping = false;
/** True while an Escape-cancelled session is still draining trailing native events. */
let cancelled = false;
/** True once a structured error event arrived for the current session so `invoke` rejection does not clobber it. */
let sessionErrored = false;
let subscribed = false;
let previousPartialAt: number | null = null;

function formatError(error: unknown): string {
  if (error instanceof Error) return error.message || String(error);
  if (typeof error === "object" && error !== null && "message" in error) {
    const message = (error as { message: unknown }).message;
    if (typeof message === "string" && message.trim()) return message;
  }
  return String(error);
}

function stopElapsedTimer() {
  if (elapsedTimer != null) {
    clearInterval(elapsedTimer);
    elapsedTimer = null;
  }
}

function startElapsedTimer() {
  stopElapsedTimer();
  elapsedStartedAt = Date.now();
  set({ elapsedSec: 0 });
  elapsedTimer = setInterval(() => {
    const next = Math.max(0, Math.floor((Date.now() - elapsedStartedAt) / 1000));
    if (next !== state.elapsedSec) set({ elapsedSec: next });
  }, 250);
}

function stopAudioLevelMeter() {
  if (levelRaf != null && typeof cancelAnimationFrame === "function") {
    cancelAnimationFrame(levelRaf);
  }
  levelRaf = null;
  if (levelStream) {
    for (const track of levelStream.getTracks()) {
      try { track.stop(); } catch { /* ignore */ }
    }
    levelStream = null;
  }
  if (levelAudioContext) {
    const ctx = levelAudioContext;
    levelAudioContext = null;
    void ctx.close().catch(() => {});
  }
  if (state.level !== 0) set({ level: 0 });
}

function startAudioLevelMeter(session: number) {
  stopAudioLevelMeter();
  if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) return;
  const AudioCtx = typeof window !== "undefined"
    ? (window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext)
    : undefined;
  if (!AudioCtx || typeof requestAnimationFrame !== "function") return;
  void navigator.mediaDevices
    .getUserMedia({ audio: true })
    .then((stream) => {
      if (state.session !== session || state.phase === "idle") {
        for (const track of stream.getTracks()) {
          try { track.stop(); } catch { /* ignore */ }
        }
        return;
      }
      levelStream = stream;
      const ctx = new AudioCtx();
      levelAudioContext = ctx;
      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      analyser.smoothingTimeConstant = 0.7;
      source.connect(analyser);
      const samples = new Uint8Array(analyser.fftSize);
      let lastPush = 0;
      const tick = (now: number) => {
        if (state.session !== session || state.phase === "idle") {
          stopAudioLevelMeter();
          return;
        }
        if (now - lastPush >= 60) {
          lastPush = now;
          analyser.getByteTimeDomainData(samples);
          let sumSq = 0;
          for (let i = 0; i < samples.length; i++) {
            const norm = (samples[i] - 128) / 128;
            sumSq += norm * norm;
          }
          const rms = Math.sqrt(sumSq / samples.length);
          const scaled = Math.min(1, Math.max(0, rms * 3.2));
          if (Math.abs(scaled - state.level) >= 0.02 || (scaled === 0 && state.level !== 0)) {
            set({ level: scaled });
          }
        }
        levelRaf = requestAnimationFrame(tick);
      };
      levelRaf = requestAnimationFrame(tick);
    })
    .catch(() => {
      /* gracefully degrade to subtle CSS pulse when mic stream cannot be sampled */
    });
}

function handleDictationEvent(p: DictationEvent) {
  const currentWindow = appWindow();
  if (p.window != null && p.window !== currentWindow) {
    if (p.kind === "listening" || p.kind === "transcribing") {
      if (state.externalWindow !== p.window) set({ externalWindow: p.window });
    } else if (p.kind === "stopped" || p.kind === "error") {
      if (state.externalWindow === p.window) {
        set({
          externalWindow: null,
          ...(state.error === OTHER_WINDOW_DICTATION_ERROR ? { error: null } : {}),
        });
      }
    }
    return;
  }
  trace(p);
  if (cancelled) {
    if (p.kind === "stopped" || p.kind === "error") {
      cancelled = false;
      stopping = false;
    }
    return;
  }
  switch (p.kind) {
    case "listening":
      // A stop asked for while the microphone was still opening stays a
      // stop. A second one can come mid-dictation, when a local model's
      // stream broke and its words now wait for the end.
      if (!stopping && elapsedTimer == null) startElapsedTimer();
      set({
        phase: stopping ? "finishing" : "listening",
        error: null,
        settings: null,
        live: p.live !== false,
        externalWindow: null,
      });
      break;
    case "transcribing":
      set({ phase: "finishing" });
      break;
    case "partial":
      {
        const now = performance.now();
        const sincePreviousMs = previousPartialAt == null ? undefined : now - previousPartialAt;
        buffer = applyPartial(buffer, p.text ?? "", { segment: p.segment, raw: p.raw, sincePreviousMs });
        previousPartialAt = now;
      }
      set({ text: spokenText(buffer), raw: buffer.rawCommitted == null ? undefined : rawSpokenText(buffer), parts: buffer.parts });
      break;
    case "final":
      buffer = applyFinal(buffer, p.text ?? "", { segment: p.segment, raw: p.raw });
      previousPartialAt = null;
      set({ text: spokenText(buffer), raw: buffer.rawCommitted == null ? undefined : rawSpokenText(buffer), parts: buffer.parts });
      break;
    case "error":
      previousPartialAt = null;
      stopping = false;
      sessionErrored = true;
      stopElapsedTimer();
      stopAudioLevelMeter();
      set({ phase: "idle", error: p.message ?? "Dictation failed.", settings: p.settings ?? null, target: null, level: 0, elapsedSec: 0 });
      break;
    case "stopped":
      previousPartialAt = null;
      stopping = false;
      stopElapsedTimer();
      stopAudioLevelMeter();
      set({ phase: "idle", target: null, level: 0, elapsedSec: 0 });
      break;
  }
}

async function subscribe() {
  if (subscribed) return;
  subscribed = true;
  try {
    await listen<DictationEvent>("dictation", (e) => {
      handleDictationEvent(e.payload);
    });
  } catch {
    subscribed = false;
    /* outside a webview */
  }
}

export async function dictationAvailable(): Promise<boolean> {
  if (state.available != null) return state.available;
  try {
    const ok = await invoke<boolean>("dictation_available");
    if (ok) {
      backend = "native";
      set({ available: true });
      void subscribe();
      void refreshDictationEngine();
      return true;
    }
  } catch {
    /* native backend unavailable; check Web Speech fallback below */
  }
  if (getWebSpeechCtor()) {
    backend = "web-speech";
    set({ available: true, engine: "Web Speech" });
    return true;
  }
  backend = "none";
  set({ available: false });
  return false;
}

/** Re-read which engine is selected; the settings tab calls this after a change. */
export async function refreshDictationEngine() {
  if (backend === "web-speech") {
    set({ engine: "Web Speech" });
    return;
  }
  try {
    const [settings, models] = await Promise.all([
      invoke<{ model: string }>("transcription_preferences"),
      invoke<{ id: string; name: string; installed: boolean }[]>("transcription_models"),
    ]);
    const m = models.find((x) => x.id === settings.model);
    set({ engine: m && m.installed ? m.name : "Apple" });
  } catch {
    /* outside a webview */
  }
}

function webSpeechError(code: string): { message: string; settings?: "microphone" } {
  switch (code) {
    case "not-allowed":
    case "service-not-allowed":
      return { message: "Microphone access was denied. Allow microphone access to dictate.", settings: "microphone" };
    case "audio-capture":
      return { message: "No microphone was found. Check your audio input settings." };
    case "network":
      return { message: "Speech recognition could not connect. Check your network and try again." };
    default:
      return { message: "Dictation failed. Try again." };
  }
}

function startWebSpeechDictation(session: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const Ctor = getWebSpeechCtor();
    if (!Ctor) {
      handleDictationEvent({ kind: "error", message: "Speech recognition is not supported in this browser." });
      resolve();
      return;
    }
    const recognition = new Ctor();
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.lang = (typeof navigator !== "undefined" && navigator.language) || "en-US";
    activeWebRecognition = recognition;

    let settled = false;
    const settle = () => {
      if (!settled) {
        settled = true;
        resolve();
      }
    };

    recognition.onstart = () => {
      settle();
      if (state.session !== session) return;
      handleDictationEvent({ kind: "listening", live: true });
      startAudioLevelMeter(session);
    };

    recognition.onresult = (event) => {
      if (state.session !== session) return;
      let interim = "";
      let interimSegment = event.resultIndex;
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const result = event.results[i];
        const transcript = result?.[0]?.transcript ?? "";
        if (!transcript) continue;
        if (result?.isFinal) {
          handleDictationEvent({ kind: "final", text: transcript, segment: i });
        } else {
          interim = interim ? `${interim} ${transcript}` : transcript;
          interimSegment = i;
        }
      }
      if (interim) {
        handleDictationEvent({ kind: "partial", text: interim, segment: interimSegment });
      }
    };

    recognition.onerror = (event) => {
      settle();
      if (state.session !== session) return;
      if (event.error === "no-speech") return;
      if (event.error === "aborted" && stopping) return;
      if (activeWebRecognition === recognition) activeWebRecognition = null;
      const mapped = webSpeechError(event.error);
      handleDictationEvent({ kind: "error", message: mapped.message, settings: mapped.settings });
    };

    recognition.onend = () => {
      settle();
      if (activeWebRecognition === recognition) activeWebRecognition = null;
      if (state.session !== session || state.phase === "idle") return;
      handleDictationEvent({ kind: "stopped" });
    };

    try {
      recognition.start();
    } catch (e) {
      settle();
      if (activeWebRecognition === recognition) activeWebRecognition = null;
      handleDictationEvent({ kind: "error", message: formatError(e) });
    }
  });
}

/**
 * Start listening for `target`. The session number comes back at once — before
 * anything can be recognised — so the composer that asked for the dictation can
 * tell its own text from a later one's. `null` if dictation is already going
 * or the next recording's input preference is still being saved.
 */
export function startDictation(target: string, personalization?: DictationContext): number | null {
  if (state.phase !== "idle" || isTranscriptionInputSaving()) return null;
  if (state.externalWindow != null) {
    set({ error: OTHER_WINDOW_DICTATION_ERROR, settings: null });
    return null;
  }
  // Track identities from the first result, even before optional raw metadata.
  buffer = { ...EMPTY_BUFFER, parts: [] };
  previousPartialAt = null;
  stopping = false;
  cancelled = false;
  sessionErrored = false;
  stopElapsedTimer();
  stopAudioLevelMeter();
  const session = state.session + 1;
  set({
    phase: "starting",
    text: "",
    raw: undefined,
    parts: undefined,
    session,
    target,
    error: null,
    settings: null,
    live: true,
    level: 0,
    elapsedSec: 0,
  });
  if (backend === "web-speech") {
    opening = startWebSpeechDictation(session);
    return session;
  }
  const windowLabel = appWindow();
  const payload = personalization
    ? { ...personalization, window: windowLabel }
    : { target, window: windowLabel };
  opening = (async () => {
    // The listener is in place before the microphone is, so no result can
    // arrive before there is somewhere for it to go.
    await subscribe();
    if (pendingStop) await pendingStop;
    if (state.session !== session || cancelled) return;
    try {
      await invoke("dictation_start", { personalization: payload });
    } catch (e) {
      if (state.session !== session || cancelled) return;
      stopping = false;
      stopElapsedTimer();
      stopAudioLevelMeter();
      if (sessionErrored) {
        set({ phase: "idle", target: null, level: 0, elapsedSec: 0 });
      } else {
        set({ phase: "idle", target: null, error: formatError(e), level: 0, elapsedSec: 0 });
      }
    }
  })();
  return session;
}

/** Cancel the active dictation and discard any in-flight recognition without inserting it. */
export async function cancelDictation() {
  if (state.phase === "idle") return;
  const cancelledSession = state.session;
  cancelled = true;
  stopping = false;
  previousPartialAt = null;
  buffer = EMPTY_BUFFER;
  stopElapsedTimer();
  stopAudioLevelMeter();
  set({
    phase: "idle",
    text: "",
    raw: undefined,
    parts: undefined,
    target: null,
    error: null,
    settings: null,
    level: 0,
    elapsedSec: 0,
  });
  const stopTask = (async () => {
    await opening;
    if (state.session !== cancelledSession) return;
    if (backend === "web-speech") {
      const recognition = activeWebRecognition;
      activeWebRecognition = null;
      cancelled = false;
      try {
        recognition?.abort();
      } catch {
        /* ignore */
      }
      return;
    }
    try {
      await invoke("dictation_stop");
    } catch {
      /* ignore backend stop errors during cancel */
    }
  })();
  pendingStop = stopTask.finally(() => {
    if (pendingStop === stopTask) pendingStop = null;
  });
  await pendingStop;
}

/** Stop listening; the last utterance is committed when the recogniser finishes it. */
export async function stopDictation() {
  if (state.phase === "idle") return;
  stopping = true;
  set({ phase: "finishing" });
  // A key held to talk can be released before the microphone is open. The stop
  // waits for the start it follows: sent sooner it would find nothing to stop,
  // and the microphone would then open and stay open.
  await opening;
  if ((state.phase as DictationPhase) === "idle") return;
  if (backend === "web-speech") {
    const recognition = activeWebRecognition;
    if (!recognition) {
      stopping = false;
      stopElapsedTimer();
      stopAudioLevelMeter();
      set({ phase: "idle", target: null, level: 0, elapsedSec: 0 });
      return;
    }
    try {
      recognition.stop();
    } catch (e) {
      activeWebRecognition = null;
      stopping = false;
      stopElapsedTimer();
      stopAudioLevelMeter();
      set({ phase: "idle", target: null, error: formatError(e), level: 0, elapsedSec: 0 });
    }
    return;
  }
  try {
    await invoke("dictation_stop");
  } catch (e) {
    stopping = false;
    stopElapsedTimer();
    stopAudioLevelMeter();
    set({ phase: "idle", target: null, error: formatError(e), level: 0, elapsedSec: 0 });
  }
}

export function clearDictationError() {
  set({ error: null, settings: null });
}

if (import.meta.hot) import.meta.hot.accept(() => window.location.reload());
