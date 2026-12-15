/**
 * Full-Duplex Desktop Voice Mode Controller & `speak` Tool Directive Extractor (PRO-617).
 *
 * Pure state machine + effect-driven controller supporting:
 * - Phases: `idle` | `listening` | `processing` | `speaking` | `interrupted`
 * - Instant barge-in cancellation of active TTS playback on user speech onset
 * - Mute and hands-free vs push-to-talk input modes
 * - Local ONNX (`silero_vad.onnx` + `sherpa-onnx`) vs OS Speech engine tracking.
 *   Local transcription isn't available yet: no capture loop feeds it audio, so
 *   model files on disk never switch the engine, and speech goes through the OS.
 * - Voice-only `speak` tool call and `<speak>` directive extraction
 */

import { invoke } from "@tauri-apps/api/core";

export type VoiceModePhase =
  | "idle"
  | "listening"
  | "processing"
  | "speaking"
  | "interrupted";

export type VoiceInputMode = "hands-free" | "push-to-talk";

export type VoiceEngineKind = "local-onnx" | "os-speech";

/** Whether anything feeds microphone audio to the local engine. Not yet. */
export const LOCAL_TRANSCRIPTION_AVAILABLE = false;

/** The engine readiness alone may choose: the local one only once it can transcribe. */
function engineForReadiness(localOnnxReady: boolean, current: VoiceEngineKind): VoiceEngineKind {
  if (!localOnnxReady) return "os-speech";
  return LOCAL_TRANSCRIPTION_AVAILABLE ? "local-onnx" : current;
}

export interface VoiceModelReadinessSummary {
  localOnnxReady: boolean;
  vadReady: boolean;
  sttReady: boolean;
  ttsReady?: boolean;
  runnerAvailable?: boolean;
  activeVadModelId?: string | null;
  activeSttModelId?: string | null;
  activeTtsModelId?: string | null;
  modelsRoot?: string | null;
  installedModelCount?: number;
  totalModelCount?: number;
}

export interface VoiceModeState {
  phase: VoiceModePhase;
  enabled: boolean;
  isMuted: boolean;
  inputMode: VoiceInputMode;
  isPushToTalkPressed: boolean;
  engine: VoiceEngineKind;
  modelReadiness: VoiceModelReadinessSummary;
  /** Monotonically incremented whenever active TTS playback is cancelled (e.g. barge-in). */
  playbackGeneration: number;
  /** Active TTS utterance identifier being spoken, if any. */
  activePlaybackId: string | null;
  /** Queue of pending spoken chunks awaiting playback. */
  pendingSpeechQueue: string[];
  /** Live partial transcript from STT while user is speaking. */
  interimTranscript: string;
  /** Most recent finalized user utterance transcript. */
  lastTranscript: string;
  /** Most recent spoken agent line (from `speak` tool or sanitized reply). */
  lastSpokenText: string;
  /** Normalized microphone energy level in `[0, 1]`. */
  inputLevel: number;
  /** Count of barge-in interruptions during the current session. */
  bargeInCount: number;
  /** Last recoverable error, if any. */
  error: string | null;
}

export type VoiceModeAction =
  | { type: "START"; engine?: VoiceEngineKind }
  | { type: "STOP" }
  | { type: "TOGGLE_MUTE" }
  | { type: "SET_MUTED"; muted: boolean }
  | { type: "SET_INPUT_MODE"; inputMode: VoiceInputMode }
  | { type: "PTT_DOWN" }
  | { type: "PTT_UP" }
  | { type: "SET_ENGINE"; engine: VoiceEngineKind }
  | { type: "SET_MODEL_READINESS"; readiness: VoiceModelReadinessSummary }
  | { type: "INPUT_LEVEL"; level: number }
  | { type: "USER_SPEECH_ONSET"; probability?: number }
  | { type: "INTERIM_TRANSCRIPT"; text: string }
  | { type: "FINAL_TRANSCRIPT"; text: string }
  | { type: "AGENT_SPEAK_START"; playbackId: string; chunks: string[] }
  | { type: "AGENT_SPEAK_CHUNK_DONE"; playbackId: string }
  | { type: "AGENT_SPEAK_END"; playbackId?: string }
  | { type: "INTERRUPT"; resumeListening?: boolean }
  | { type: "RESUME_LISTENING" }
  | { type: "SET_ERROR"; message: string | null };

export interface VoiceModeTransitionEffect {
  cancelTtsPlayback: boolean;
  cancelledPlaybackId: string | null;
  submitTranscript: string | null;
  nextSpeakChunk: { playbackId: string; text: string } | null;
}

export interface VoiceModeTransitionResult {
  state: VoiceModeState;
  effect: VoiceModeTransitionEffect;
}

export const DEFAULT_VOICE_MODEL_READINESS: VoiceModelReadinessSummary = {
  localOnnxReady: false,
  vadReady: false,
  sttReady: false,
  ttsReady: false,
  activeVadModelId: null,
  activeSttModelId: null,
  activeTtsModelId: null,
};

export function createInitialVoiceModeState(
  overrides?: Partial<VoiceModeState>,
): VoiceModeState {
  const readiness = overrides?.modelReadiness ?? DEFAULT_VOICE_MODEL_READINESS;
  const defaultEngine: VoiceEngineKind = engineForReadiness(readiness.localOnnxReady, "os-speech");
  return {
    phase: "idle",
    enabled: false,
    isMuted: false,
    inputMode: "hands-free",
    isPushToTalkPressed: false,
    engine: overrides?.engine ?? defaultEngine,
    modelReadiness: readiness,
    playbackGeneration: 0,
    activePlaybackId: null,
    pendingSpeechQueue: [],
    interimTranscript: "",
    lastTranscript: "",
    lastSpokenText: "",
    inputLevel: 0,
    bargeInCount: 0,
    error: null,
    ...overrides,
  };
}

const NO_EFFECT: VoiceModeTransitionEffect = {
  cancelTtsPlayback: false,
  cancelledPlaybackId: null,
  submitTranscript: null,
  nextSpeakChunk: null,
};

function clampUnit(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

/**
 * Pure state-machine transition function returning both the next state and any
 * deterministic side-effect intent (TTS cancellation, utterance submission, next chunk).
 */
export function transitionVoiceMode(
  state: VoiceModeState,
  action: VoiceModeAction,
): VoiceModeTransitionResult {
  switch (action.type) {
    case "START": {
      const nextEngine =
        action.engine ??
        engineForReadiness(state.modelReadiness.localOnnxReady, state.engine);
      return {
        state: {
          ...state,
          enabled: true,
          phase: "listening",
          engine: nextEngine,
          error: null,
          interimTranscript: "",
          isPushToTalkPressed: false,
        },
        effect: NO_EFFECT,
      };
    }

    case "STOP": {
      const wasSpeaking = state.phase === "speaking" || state.activePlaybackId !== null;
      return {
        state: {
          ...state,
          enabled: false,
          phase: "idle",
          isPushToTalkPressed: false,
          activePlaybackId: null,
          pendingSpeechQueue: [],
          interimTranscript: "",
          inputLevel: 0,
          playbackGeneration: wasSpeaking
            ? state.playbackGeneration + 1
            : state.playbackGeneration,
        },
        effect: wasSpeaking
          ? {
              ...NO_EFFECT,
              cancelTtsPlayback: true,
              cancelledPlaybackId: state.activePlaybackId,
            }
          : NO_EFFECT,
      };
    }

    case "TOGGLE_MUTE": {
      const nextMuted = !state.isMuted;
      return {
        state: {
          ...state,
          isMuted: nextMuted,
          inputLevel: nextMuted ? 0 : state.inputLevel,
          isPushToTalkPressed: nextMuted ? false : state.isPushToTalkPressed,
        },
        effect: NO_EFFECT,
      };
    }

    case "SET_MUTED": {
      return {
        state: {
          ...state,
          isMuted: action.muted,
          inputLevel: action.muted ? 0 : state.inputLevel,
          isPushToTalkPressed: action.muted ? false : state.isPushToTalkPressed,
        },
        effect: NO_EFFECT,
      };
    }

    case "SET_INPUT_MODE": {
      return {
        state: {
          ...state,
          inputMode: action.inputMode,
          isPushToTalkPressed: false,
        },
        effect: NO_EFFECT,
      };
    }

    case "PTT_DOWN": {
      if (!state.enabled || state.isMuted || state.inputMode !== "push-to-talk") {
        return { state, effect: NO_EFFECT };
      }
      // Pressing push-to-talk while the agent is speaking acts as intentional barge-in.
      if (state.phase === "speaking") {
        return {
          state: {
            ...state,
            phase: "interrupted",
            isPushToTalkPressed: true,
            activePlaybackId: null,
            pendingSpeechQueue: [],
            playbackGeneration: state.playbackGeneration + 1,
            bargeInCount: state.bargeInCount + 1,
          },
          effect: {
            ...NO_EFFECT,
            cancelTtsPlayback: true,
            cancelledPlaybackId: state.activePlaybackId,
          },
        };
      }
      return {
        state: {
          ...state,
          phase: "listening",
          isPushToTalkPressed: true,
        },
        effect: NO_EFFECT,
      };
    }

    case "PTT_UP": {
      if (!state.isPushToTalkPressed) {
        return { state, effect: NO_EFFECT };
      }
      const pending = state.interimTranscript.trim();
      if (pending.length > 0 && state.enabled) {
        return {
          state: {
            ...state,
            isPushToTalkPressed: false,
            phase: "processing",
            interimTranscript: "",
            lastTranscript: pending,
          },
          effect: {
            ...NO_EFFECT,
            submitTranscript: pending,
          },
        };
      }
      return {
        state: {
          ...state,
          isPushToTalkPressed: false,
          phase: state.enabled ? "listening" : "idle",
        },
        effect: NO_EFFECT,
      };
    }

    case "SET_ENGINE": {
      return {
        state: {
          ...state,
          engine: action.engine,
        },
        effect: NO_EFFECT,
      };
    }

    case "SET_MODEL_READINESS": {
      const nextEngine: VoiceEngineKind = engineForReadiness(action.readiness.localOnnxReady, state.engine);
      return {
        state: {
          ...state,
          modelReadiness: action.readiness,
          engine: nextEngine,
        },
        effect: NO_EFFECT,
      };
    }

    case "INPUT_LEVEL": {
      const level = state.isMuted || !state.enabled ? 0 : clampUnit(action.level);
      if (level === state.inputLevel) {
        return { state, effect: NO_EFFECT };
      }
      return {
        state: { ...state, inputLevel: level },
        effect: NO_EFFECT,
      };
    }

    case "USER_SPEECH_ONSET": {
      if (!state.enabled || state.isMuted) {
        return { state, effect: NO_EFFECT };
      }
      if (state.inputMode === "push-to-talk" && !state.isPushToTalkPressed) {
        return { state, effect: NO_EFFECT };
      }
      if (state.phase === "speaking") {
        // Full-duplex barge-in: immediately cancel active TTS playback and mark interrupted.
        return {
          state: {
            ...state,
            phase: "interrupted",
            activePlaybackId: null,
            pendingSpeechQueue: [],
            playbackGeneration: state.playbackGeneration + 1,
            bargeInCount: state.bargeInCount + 1,
          },
          effect: {
            ...NO_EFFECT,
            cancelTtsPlayback: true,
            cancelledPlaybackId: state.activePlaybackId,
          },
        };
      }
      if (state.phase === "interrupted") {
        return {
          state: {
            ...state,
            phase: "listening",
          },
          effect: NO_EFFECT,
        };
      }
      return { state, effect: NO_EFFECT };
    }

    case "INTERIM_TRANSCRIPT": {
      if (!state.enabled || state.isMuted) {
        return { state, effect: NO_EFFECT };
      }
      if (state.inputMode === "push-to-talk" && !state.isPushToTalkPressed) {
        return { state, effect: NO_EFFECT };
      }
      const cleaned = action.text.trim();
      const nextPhase: VoiceModePhase =
        state.phase === "interrupted" ? "listening" : state.phase;
      return {
        state: {
          ...state,
          phase: nextPhase,
          interimTranscript: cleaned,
        },
        effect: NO_EFFECT,
      };
    }

    case "FINAL_TRANSCRIPT": {
      if (!state.enabled || state.isMuted) {
        return { state, effect: NO_EFFECT };
      }
      const cleaned = action.text.trim();
      if (!cleaned) {
        return {
          state: {
            ...state,
            interimTranscript: "",
            phase: state.phase === "interrupted" ? "listening" : state.phase,
          },
          effect: NO_EFFECT,
        };
      }
      const wasSpeaking = state.phase === "speaking" || state.activePlaybackId !== null;
      return {
        state: {
          ...state,
          phase: "processing",
          interimTranscript: "",
          lastTranscript: cleaned,
          activePlaybackId: null,
          pendingSpeechQueue: [],
          playbackGeneration: wasSpeaking
            ? state.playbackGeneration + 1
            : state.playbackGeneration,
        },
        effect: {
          ...NO_EFFECT,
          cancelTtsPlayback: wasSpeaking,
          cancelledPlaybackId: wasSpeaking ? state.activePlaybackId : null,
          submitTranscript: cleaned,
        },
      };
    }

    case "AGENT_SPEAK_START": {
      if (!state.enabled) {
        return { state, effect: NO_EFFECT };
      }
      const chunks = action.chunks.map((c) => c.trim()).filter(Boolean);
      if (chunks.length === 0) {
        return {
          state: {
            ...state,
            phase: "listening",
          },
          effect: NO_EFFECT,
        };
      }
      const [first, ...rest] = chunks;
      return {
        state: {
          ...state,
          phase: "speaking",
          activePlaybackId: action.playbackId,
          pendingSpeechQueue: rest,
          lastSpokenText: first,
          error: null,
        },
        effect: {
          ...NO_EFFECT,
          nextSpeakChunk: { playbackId: action.playbackId, text: first },
        },
      };
    }

    case "AGENT_SPEAK_CHUNK_DONE": {
      if (!state.enabled || state.activePlaybackId !== action.playbackId) {
        // Stale completion from a cancelled playback generation — ignore.
        return { state, effect: NO_EFFECT };
      }
      if (state.pendingSpeechQueue.length > 0) {
        const [next, ...rest] = state.pendingSpeechQueue;
        return {
          state: {
            ...state,
            phase: "speaking",
            pendingSpeechQueue: rest,
            lastSpokenText: next,
          },
          effect: {
            ...NO_EFFECT,
            nextSpeakChunk: { playbackId: action.playbackId, text: next },
          },
        };
      }
      return {
        state: {
          ...state,
          phase: "listening",
          activePlaybackId: null,
          pendingSpeechQueue: [],
        },
        effect: NO_EFFECT,
      };
    }

    case "AGENT_SPEAK_END": {
      if (
        action.playbackId &&
        state.activePlaybackId !== null &&
        state.activePlaybackId !== action.playbackId
      ) {
        return { state, effect: NO_EFFECT };
      }
      return {
        state: {
          ...state,
          phase: state.enabled ? "listening" : "idle",
          activePlaybackId: null,
          pendingSpeechQueue: [],
        },
        effect: NO_EFFECT,
      };
    }

    case "INTERRUPT": {
      if (!state.enabled) {
        return { state, effect: NO_EFFECT };
      }
      const wasSpeaking = state.phase === "speaking" || state.activePlaybackId !== null;
      const nextPhase: VoiceModePhase = action.resumeListening ? "listening" : "interrupted";
      return {
        state: {
          ...state,
          phase: nextPhase,
          activePlaybackId: null,
          pendingSpeechQueue: [],
          playbackGeneration: state.playbackGeneration + 1,
          bargeInCount: wasSpeaking ? state.bargeInCount + 1 : state.bargeInCount,
        },
        effect: {
          ...NO_EFFECT,
          cancelTtsPlayback: true,
          cancelledPlaybackId: state.activePlaybackId,
        },
      };
    }

    case "RESUME_LISTENING": {
      if (!state.enabled) {
        return { state, effect: NO_EFFECT };
      }
      return {
        state: {
          ...state,
          phase: "listening",
        },
        effect: NO_EFFECT,
      };
    }

    case "SET_ERROR": {
      return {
        state: {
          ...state,
          error: action.message,
        },
        effect: NO_EFFECT,
      };
    }
  }
}

/** Pure Redux/React-compatible reducer wrapper around `transitionVoiceMode`. */
export function voiceModeReducer(
  state: VoiceModeState,
  action: VoiceModeAction,
): VoiceModeState {
  return transitionVoiceMode(state, action).state;
}

// ---------------------------------------------------------------------------
// Voice-Only `speak` Tool Directive Extraction
// ---------------------------------------------------------------------------

export interface AgentToolCallLike {
  name: string;
  arguments?: Record<string, unknown> | string | null;
  input?: Record<string, unknown> | string | null;
}

export interface SpeakDirective {
  text: string;
  source: "tool-call" | "xml-tag";
  interruptible: boolean;
}

const SPEAK_TOOL_NAME_RE = /^(?:speak|terminalx_voice\.speak|mcp__[a-z0-9_-]*voice[a-z0-9_-]*__speak)$/i;
const SPEAK_TAG_RE = /<speak(?:\s+[^>]*)?>([\s\S]*?)<\/speak>/gi;

/**
 * Returns true if an MCP/agent tool name corresponds to the voice-only `speak` tool.
 */
export function isVoiceSpeakToolName(toolName: string): boolean {
  return SPEAK_TOOL_NAME_RE.test(toolName.trim());
}

/**
 * Extracts voice-only `speak` directives from structured agent tool calls and/or
 * `<speak>...</speak>` inline tags in agent replies.
 */
export function extractSpeakDirectives(input: {
  text?: string | null;
  toolCalls?: readonly AgentToolCallLike[] | null;
}): SpeakDirective[] {
  const directives: SpeakDirective[] = [];

  if (input.toolCalls) {
    for (const call of input.toolCalls) {
      if (!isVoiceSpeakToolName(call.name)) {
        continue;
      }
      const rawPayload = call.arguments ?? call.input;
      const parsed = parseToolPayload(rawPayload);
      const rawText =
        typeof parsed?.text === "string"
          ? parsed.text
          : typeof parsed?.message === "string"
            ? parsed.message
            : typeof parsed?.utterance === "string"
              ? parsed.utterance
              : "";
      const cleaned = sanitizeSpeechPreview(rawText);
      if (cleaned) {
        directives.push({
          text: cleaned,
          source: "tool-call",
          interruptible: parsed?.interruptible !== false,
        });
      }
    }
  }

  if (input.text) {
    for (const match of input.text.matchAll(SPEAK_TAG_RE)) {
      const cleaned = sanitizeSpeechPreview(match[1] ?? "");
      if (cleaned) {
        directives.push({
          text: cleaned,
          source: "xml-tag",
          interruptible: true,
        });
      }
    }
  }

  return directives;
}

function parseToolPayload(
  payload: Record<string, unknown> | string | null | undefined,
): Record<string, unknown> | null {
  if (!payload) return null;
  if (typeof payload === "object") return payload;
  try {
    const parsed: unknown = JSON.parse(payload);
    return parsed && typeof parsed === "object"
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return { text: payload };
  }
}

/**
 * Lightweight client-side speech sanitizer (mirrors `voice_duplex::format_for_speech`
 * for instant UI/controller preview and fallback when Tauri backend is unavailable).
 */
export function sanitizeSpeechPreview(raw: string): string {
  return raw
    .replace(/```[\s\S]*?```/g, " Code snippet omitted. ")
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, " $1 ")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, " $1 ")
    .replace(/https?:\/\/[^\s<>)\]]+/g, " a link ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/(\*\*|__|~~)/g, "")
    .replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+)/gm, "")
    .replace(/\s+/g, " ")
    .trim();
}

// ---------------------------------------------------------------------------
// Effectful Full-Duplex Voice Mode Controller
// ---------------------------------------------------------------------------

export interface VoiceModeControllerDeps {
  onCancelTts?: (cancelledPlaybackId: string | null) => void;
  onSpeakChunk?: (playbackId: string, text: string) => void;
  onSubmitTranscript?: (transcript: string) => void;
  onStartCapture?: () => void;
  onStopCapture?: () => void;
}

export interface VoiceModeController {
  getState(): VoiceModeState;
  subscribe(listener: (state: VoiceModeState) => void): () => void;
  dispatch(action: VoiceModeAction): VoiceModeState;
  start(engine?: VoiceEngineKind): VoiceModeState;
  stop(): VoiceModeState;
  toggleMute(): VoiceModeState;
  setInputMode(inputMode: VoiceInputMode): VoiceModeState;
  pushToTalkDown(): VoiceModeState;
  pushToTalkUp(): VoiceModeState;
  handleUserSpeechOnset(probability?: number): VoiceModeState;
  handleInterimTranscript(text: string): VoiceModeState;
  handleFinalTranscript(text: string): VoiceModeState;
  handleAgentSpeak(playbackId: string, chunks: string[]): VoiceModeState;
  handleTtsChunkFinished(playbackId: string): VoiceModeState;
  interrupt(resumeListening?: boolean): VoiceModeState;
}

export function createVoiceModeController(
  deps: VoiceModeControllerDeps = {},
  initialOverrides?: Partial<VoiceModeState>,
): VoiceModeController {
  let state = createInitialVoiceModeState(initialOverrides);
  const listeners = new Set<(next: VoiceModeState) => void>();

  function emit(): void {
    for (const listener of listeners) {
      listener(state);
    }
  }

  function dispatch(action: VoiceModeAction): VoiceModeState {
    const prev = state;
    const { state: next, effect } = transitionVoiceMode(prev, action);
    state = next;

    if (!prev.enabled && next.enabled) {
      deps.onStartCapture?.();
    } else if (prev.enabled && !next.enabled) {
      deps.onStopCapture?.();
    }

    if (effect.cancelTtsPlayback) {
      deps.onCancelTts?.(effect.cancelledPlaybackId);
    }
    if (effect.submitTranscript) {
      deps.onSubmitTranscript?.(effect.submitTranscript);
    }
    if (effect.nextSpeakChunk) {
      deps.onSpeakChunk?.(effect.nextSpeakChunk.playbackId, effect.nextSpeakChunk.text);
    }

    if (next !== prev) {
      emit();
    }
    return state;
  }

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    dispatch,
    start: (engine) => dispatch({ type: "START", engine }),
    stop: () => dispatch({ type: "STOP" }),
    toggleMute: () => dispatch({ type: "TOGGLE_MUTE" }),
    setInputMode: (inputMode) => dispatch({ type: "SET_INPUT_MODE", inputMode }),
    pushToTalkDown: () => dispatch({ type: "PTT_DOWN" }),
    pushToTalkUp: () => dispatch({ type: "PTT_UP" }),
    handleUserSpeechOnset: (probability) =>
      dispatch({ type: "USER_SPEECH_ONSET", probability }),
    handleInterimTranscript: (text) => dispatch({ type: "INTERIM_TRANSCRIPT", text }),
    handleFinalTranscript: (text) => dispatch({ type: "FINAL_TRANSCRIPT", text }),
    handleAgentSpeak: (playbackId, chunks) =>
      dispatch({ type: "AGENT_SPEAK_START", playbackId, chunks }),
    handleTtsChunkFinished: (playbackId) =>
      dispatch({ type: "AGENT_SPEAK_CHUNK_DONE", playbackId }),
    interrupt: (resumeListening) =>
      dispatch({ type: "INTERRUPT", resumeListening }),
  };
}

// ---------------------------------------------------------------------------
// Desktop Tauri IPC Bridges (Local ONNX Models, Audio Bridge & Speech Format)
// ---------------------------------------------------------------------------

export interface VoiceModelStatusEntry {
  id: string;
  label?: string;
  kind?: "vad" | "stt-offline" | "tts";
  family?: string;
  readiness?: "ready" | "notInstalled" | "incomplete" | "corrupted" | "invalidPath";
  modelDir?: string;
  missingFiles?: string[];
  corruptedFiles?: string[];
  // Legacy optional fields preserved for existing mocks
  role?: string;
  relativePath?: string;
  installed?: boolean;
  verified?: boolean;
  byteLength?: number | null;
  error?: string | null;
}

export interface VoiceModelFileSpec {
  relativePath: string;
  expectedSha256?: string | null;
  minSizeBytes: number;
  required: boolean;
}

export interface VoiceModelCatalogEntry {
  id: string;
  label: string;
  description: string;
  kind: "vad" | "stt-offline" | "tts";
  family: string;
  languages: string[];
  downloadSizeBytes: number;
  extractedDir: string;
  files: VoiceModelFileSpec[];
  defaultForRole: boolean;
}

export interface VoiceRuntimeReadiness {
  modelsRoot: string;
  localOnnxReady: boolean;
  vadReady: boolean;
  sttReady: boolean;
  ttsReady: boolean;
  runnerAvailable?: boolean;
  activeVadModelId: string | null;
  activeSttModelId: string | null;
  activeTtsModelId: string | null;
  models: VoiceModelStatusEntry[];
}

export interface VoiceModelSetupResult {
  modelsRoot: string;
  createdDirs: string[];
  manifestPath: string;
  readiness: VoiceRuntimeReadiness;
}

export interface VoiceUtteranceBridgeResult {
  engine: VoiceEngineKind | string;
  transcript?: string | null;
  fallbackToBrowser: boolean;
  fallbackReason?: string | null;
  speechDetected: boolean;
  bargeInDetected: boolean;
  rmsLevel: number;
  durationMs: number;
  activeSttModelId?: string | null;
}

export interface FormattedSpeechOutput {
  spokenText: string;
  chunks: string[];
  omittedCodeBlocks: number;
  replacedUrls: number;
  replacedPaths: number;
  truncated: boolean;
}

export function toVoiceModelReadinessSummary(
  status: VoiceRuntimeReadiness,
): VoiceModelReadinessSummary {
  const models = Array.isArray(status.models) ? status.models : [];
  const installedModelCount = models.filter(
    (model) => model.readiness === "ready" || model.installed === true,
  ).length;
  return {
    localOnnxReady: Boolean(status.localOnnxReady),
    vadReady: Boolean(status.vadReady),
    sttReady: Boolean(status.sttReady),
    ttsReady: Boolean(status.ttsReady),
    runnerAvailable: status.runnerAvailable,
    activeVadModelId: status.activeVadModelId ?? null,
    activeSttModelId: status.activeSttModelId ?? null,
    activeTtsModelId: status.activeTtsModelId ?? null,
    modelsRoot: status.modelsRoot ?? null,
    installedModelCount,
    totalModelCount: models.length,
  };
}

export async function invokeVoiceModelCatalog(): Promise<VoiceModelCatalogEntry[]> {
  return invoke<VoiceModelCatalogEntry[]>("voice_model_catalog");
}

export async function invokeVoiceModelStatus(
  modelsDir?: string | null,
): Promise<VoiceRuntimeReadiness> {
  return invoke<VoiceRuntimeReadiness>("voice_model_status", {
    modelsDir: modelsDir ?? null,
  });
}

export async function invokePrepareVoiceModelsDirectory(
  modelsDir?: string | null,
): Promise<VoiceModelSetupResult> {
  return invoke<VoiceModelSetupResult>("prepare_voice_models_directory", {
    modelsDir: modelsDir ?? null,
  });
}

export async function invokeDownloadVoiceModelAsset(input: {
  modelId: string;
  relativePath: string;
  url: string;
  expectedSha256?: string | null;
  modelsDir?: string | null;
}): Promise<VoiceModelStatusEntry> {
  return invoke<VoiceModelStatusEntry>("download_voice_model_asset", {
    modelId: input.modelId,
    relativePath: input.relativePath,
    url: input.url,
    expectedSha256: input.expectedSha256 ?? null,
    modelsDir: input.modelsDir ?? null,
  });
}

export async function invokeTranscribeVoiceUtterance(input: {
  audioBase64: string;
  sampleRateHz?: number | null;
  agentSpeaking?: boolean;
  modelsDir?: string | null;
}): Promise<VoiceUtteranceBridgeResult> {
  return invoke<VoiceUtteranceBridgeResult>("transcribe_voice_utterance", {
    audioBase64: input.audioBase64,
    sampleRateHz: input.sampleRateHz ?? null,
    agentSpeaking: input.agentSpeaking ?? false,
    modelsDir: input.modelsDir ?? null,
  });
}

export async function invokeFormatVoiceSpeakOutput(
  text: string,
  options?: { maxChunkChars?: number | null; maxTotalChars?: number | null },
): Promise<FormattedSpeechOutput> {
  return invoke<FormattedSpeechOutput>("format_voice_speak_output", {
    text,
    maxChunkChars: options?.maxChunkChars ?? null,
    maxTotalChars: options?.maxTotalChars ?? null,
  });
}
