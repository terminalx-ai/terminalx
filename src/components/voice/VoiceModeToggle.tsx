/**
 * Full-Duplex Voice Mode Composer Integration (PRO-617).
 *
 * Bridges `VoiceModeBar` and `createVoiceModeController` to:
 * - Tauri commands `voice_model_status`, `prepare_voice_models_directory`,
 *   `transcribe_voice_utterance`, and `format_voice_speak_output`
 * - Desktop 16 kHz mono PCM microphone capture feeding local ONNX transcription
 *   when verified local models and `sherpa-onnx-offline` runner are ready
 * - Browser SpeechRecognition fallback + SpeechSynthesis playback with instant barge-in
 * - Completed agent replies and `<speak>` tool/tag directives
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { Radio } from "@/icons";
import { Button } from "@/components/ui/button";
import { WithTooltip } from "@/components/ui/tooltip";
import { cn } from "@/lib/cn";
import type { Turn } from "@/lib/transcript";
import {
  createDesktopMicCapture,
  type DesktopMicCaptureOptions,
  type DesktopVoiceCapture,
} from "@/lib/voiceCapture";
import {
  createVoiceModeController,
  extractSpeakDirectives,
  invokeFormatVoiceSpeakOutput,
  invokePrepareVoiceModelsDirectory,
  invokeTranscribeVoiceUtterance,
  invokeVoiceModelStatus,
  sanitizeSpeechPreview,
  toVoiceModelReadinessSummary,
  type AgentToolCallLike,
  type VoiceInputMode,
  type VoiceModeController,
  type VoiceModeState,
  type VoiceUtteranceBridgeResult,
} from "@/lib/voiceMode";
import { VoiceModeBar } from "./VoiceModeBar";

interface SpeechRecognitionAlternativeLike {
  transcript?: string;
}

interface SpeechRecognitionResultLike {
  isFinal?: boolean;
  0?: SpeechRecognitionAlternativeLike;
}

interface SpeechRecognitionEventLike {
  resultIndex?: number;
  results?: ArrayLike<SpeechRecognitionResultLike>;
}

interface SpeechRecognitionErrorEventLike {
  error?: string;
  message?: string;
}

interface SpeechRecognitionLike {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onspeechstart: (() => void) | null;
  onsoundstart: (() => void) | null;
  onerror: ((event: SpeechRecognitionErrorEventLike) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

function getSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
  if (typeof window === "undefined") return null;
  const win = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return win.SpeechRecognition ?? win.webkitSpeechRecognition ?? null;
}

function getSpeechSynthesis(): SpeechSynthesis | null {
  if (typeof window === "undefined" || !("speechSynthesis" in window)) return null;
  return window.speechSynthesis ?? null;
}

const BENIGN_SPEECH_ERRORS = new Set(["aborted", "no-speech"]);

function latestCompletedAssistantReply(turns: readonly Turn[] | undefined): {
  key: string;
  text: string;
} | null {
  if (!turns || turns.length === 0) return null;
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const turn = turns[i];
    if (!turn || turn.live) continue;
    const text = turn.finalText?.trim();
    if (text) {
      return { key: `${turn.key}:${text.length}`, text };
    }
  }
  return null;
}

export interface UseVoiceModeSessionOptions {
  disabled?: boolean;
  turns?: readonly Turn[];
  modelsDir?: string | null;
  onSubmitTranscript?: (transcript: string) => void;
  /** Optional desktop PCM capture factory override (defaults to Web Audio capture). */
  createMicCapture?: (options: DesktopMicCaptureOptions) => DesktopVoiceCapture;
}

export interface VoiceModeSession {
  open: boolean;
  state: VoiceModeState;
  controller: VoiceModeController;
  setupBusy: boolean;
  setupNote: string | null;
  toggleOpen: () => void;
  toggleActive: () => void;
  toggleMute: () => void;
  interrupt: () => void;
  setInputMode: (mode: VoiceInputMode) => void;
  pushToTalkDown: () => void;
  pushToTalkUp: () => void;
  refreshModelStatus: () => Promise<void>;
  setupModels: () => Promise<void>;
  transcribePcmChunk: (
    audioBase64: string,
    sampleRateHz?: number,
  ) => Promise<VoiceUtteranceBridgeResult | null>;
  speakAgentReply: (text: string, toolCalls?: readonly AgentToolCallLike[]) => Promise<void>;
}

export function useVoiceModeSession({
  disabled = false,
  turns,
  modelsDir = null,
  onSubmitTranscript,
  createMicCapture = createDesktopMicCapture,
}: UseVoiceModeSessionOptions = {}): VoiceModeSession {
  const [open, setOpen] = useState(false);
  const [setupBusy, setSetupBusy] = useState(false);
  const setupBusyRef = useRef(false);
  const [setupNote, setSetupNote] = useState<string | null>(null);
  const submitRef = useRef(onSubmitTranscript);
  submitRef.current = onSubmitTranscript;
  const createMicCaptureRef = useRef(createMicCapture);
  createMicCaptureRef.current = createMicCapture;
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const micCaptureRef = useRef<DesktopVoiceCapture | null>(null);
  const captureGenRef = useRef(0);
  const transcribeQueueRef = useRef<Promise<unknown>>(Promise.resolve());
  const transcribePcmChunkRef = useRef<
    ((
      audioBase64: string,
      sampleRateHz?: number,
      captureGen?: number,
    ) => Promise<VoiceUtteranceBridgeResult | null>) | null
  >(null);
  const playbackCounterRef = useRef(0);
  const lastSpokenReplyKeyRef = useRef<string | null>(null);
  const mountedRef = useRef(true);

  const stopLocalMicCapture = useCallback(() => {
    captureGenRef.current += 1;
    transcribeQueueRef.current = Promise.resolve();
    const capture = micCaptureRef.current;
    micCaptureRef.current = null;
    if (!capture) return;
    try {
      capture.stop();
    } catch {
      // Ignore teardown errors when desktop mic capture is already stopped.
    }
  }, []);

  const stopRecognition = useCallback(() => {
    const recognition = recognitionRef.current;
    recognitionRef.current = null;
    if (!recognition) return;
    recognition.onresult = null;
    recognition.onspeechstart = null;
    recognition.onsoundstart = null;
    recognition.onerror = null;
    recognition.onend = null;
    try {
      recognition.abort();
    } catch {
      try {
        recognition.stop();
      } catch {
        // Ignore teardown errors when browser speech recognition is already stopped.
      }
    }
  }, []);

  const cancelBrowserTts = useCallback(() => {
    try {
      getSpeechSynthesis()?.cancel();
    } catch {
      // Ignore synthesis cancel errors in non-browser/jsdom environments.
    }
  }, []);

  const controllerRef = useRef<VoiceModeController | null>(null);

  const startRecognition = useCallback(() => {
    const Ctor = getSpeechRecognitionCtor();
    const controller = controllerRef.current;
    if (!Ctor || !controller) return;

    stopRecognition();
    try {
      const recognition = new Ctor();
      recognition.continuous = true;
      recognition.interimResults = true;
      recognition.lang =
        typeof navigator !== "undefined" && navigator.language ? navigator.language : "en-US";

      const handleSpeechOnset = () => {
        const current = controller.getState();
        if (!current.enabled || current.isMuted) return;
        controller.handleUserSpeechOnset(1);
      };
      recognition.onspeechstart = handleSpeechOnset;
      recognition.onsoundstart = handleSpeechOnset;

      recognition.onresult = (event) => {
        const results = event.results;
        if (!results || results.length === 0) return;
        let interim = "";
        let finalText = "";
        const startIndex = event.resultIndex ?? 0;
        for (let i = startIndex; i < results.length; i += 1) {
          const item = results[i];
          const transcript = item?.[0]?.transcript?.trim() ?? "";
          if (!transcript) continue;
          if (item?.isFinal) {
            finalText = finalText ? `${finalText} ${transcript}` : transcript;
          } else {
            interim = interim ? `${interim} ${transcript}` : transcript;
          }
        }
        if (interim) {
          controller.handleUserSpeechOnset(0.8);
          controller.handleInterimTranscript(interim);
        }
        if (finalText) {
          controller.handleFinalTranscript(finalText);
        }
      };

      recognition.onerror = (event) => {
        const code = event.error ?? "";
        if (!code || BENIGN_SPEECH_ERRORS.has(code)) return;
        controller.dispatch({
          type: "SET_ERROR",
          message: event.message || `Speech recognition error (${code})`,
        });
      };

      recognition.onend = () => {
        if (!mountedRef.current || recognitionRef.current !== recognition) return;
        const current = controller.getState();
        if (current.enabled && !current.isMuted && current.inputMode === "hands-free") {
          try {
            recognition.start();
          } catch {
            // Browser may reject immediate restart if mic was revoked.
          }
        }
      };

      recognitionRef.current = recognition;
      recognition.start();
    } catch {
      // Gracefully keep controller active even if browser speech capture cannot start.
    }
  }, [stopRecognition]);

  const startLocalMicCapture = useCallback(() => {
    const controller = controllerRef.current;
    if (!controller) return;
    const current = controller.getState();
    if (!current.enabled || current.isMuted) return;

    stopRecognition();
    stopLocalMicCapture();
    const gen = ++captureGenRef.current;

    const capture = createMicCaptureRef.current({
      inputMode: current.inputMode,
      pushToTalkActive: current.isPushToTalkPressed,
      agentSpeaking: current.phase === "speaking",
      muted: current.isMuted,
      onLevel: (level) => {
        if (!mountedRef.current || captureGenRef.current !== gen) return;
        controller.dispatch({ type: "INPUT_LEVEL", level });
      },
      onSpeechOnset: () => {
        if (!mountedRef.current || captureGenRef.current !== gen) return;
        const latest = controller.getState();
        if (!latest.enabled || latest.isMuted) return;
        controller.handleUserSpeechOnset(1);
      },
      onUtterance: (utterance) => {
        if (!mountedRef.current || captureGenRef.current !== gen) return;
        void transcribePcmChunkRef.current?.(
          utterance.audioBase64,
          utterance.sampleRateHz,
          gen,
        );
      },
    });

    micCaptureRef.current = capture;
    void capture.start().catch((err) => {
      if (!mountedRef.current || captureGenRef.current !== gen) {
        try {
          capture.stop();
        } catch {
          // Ignore stale capture cleanup errors.
        }
        return;
      }
      stopLocalMicCapture();
      const message =
        err instanceof Error && err.message
          ? err.message
          : "Desktop microphone capture unavailable — using OS speech fallback.";
      setSetupNote(message);
      controller.dispatch({ type: "SET_ENGINE", engine: "os-speech" });
      const latest = controller.getState();
      if (latest.enabled && !latest.isMuted && !recognitionRef.current) {
        startRecognition();
      }
    });
  }, [startRecognition, stopLocalMicCapture, stopRecognition]);

  const stopAllCapture = useCallback(() => {
    stopLocalMicCapture();
    stopRecognition();
  }, [stopLocalMicCapture, stopRecognition]);

  if (!controllerRef.current) {
    controllerRef.current = createVoiceModeController({
      onStartCapture: () => {
        const current = controllerRef.current?.getState();
        if (current?.engine === "local-onnx") {
          startLocalMicCapture();
        } else {
          startRecognition();
        }
      },
      onStopCapture: () => {
        stopAllCapture();
      },
      onCancelTts: () => {
        cancelBrowserTts();
      },
      onSubmitTranscript: (transcript) => {
        submitRef.current?.(transcript);
      },
      onSpeakChunk: (playbackId, text) => {
        const synth = getSpeechSynthesis();
        const Utterance =
          typeof window !== "undefined"
            ? (window as unknown as { SpeechSynthesisUtterance?: typeof SpeechSynthesisUtterance })
                .SpeechSynthesisUtterance
            : undefined;
        if (!synth || !Utterance) {
          return;
        }
        try {
          const utterance = new Utterance(text);
          utterance.onend = () => {
            if (!mountedRef.current) return;
            controllerRef.current?.handleTtsChunkFinished(playbackId);
          };
          utterance.onerror = () => {
            if (!mountedRef.current) return;
            controllerRef.current?.handleTtsChunkFinished(playbackId);
          };
          synth.speak(utterance);
        } catch {
          // Ignore synthesis playback failures in test/headless runtimes.
        }
      },
    });
  }

  const controller = controllerRef.current;
  const [state, setState] = useState<VoiceModeState>(() => controller.getState());

  useEffect(() => {
    mountedRef.current = true;
    const unsubscribe = controller.subscribe(setState);
    return () => {
      mountedRef.current = false;
      unsubscribe();
      controller.stop();
      stopAllCapture();
      cancelBrowserTts();
    };
  }, [controller, stopAllCapture, cancelBrowserTts]);

  // Keep the active capture pipeline synchronized with engine and mute state.
  useEffect(() => {
    if (!state.enabled || state.isMuted) {
      stopAllCapture();
      return;
    }
    if (state.engine === "local-onnx") {
      if (!micCaptureRef.current) {
        startLocalMicCapture();
      }
    } else {
      if (micCaptureRef.current) {
        stopLocalMicCapture();
      }
      if (!recognitionRef.current) {
        startRecognition();
      }
    }
  }, [
    state.enabled,
    state.isMuted,
    state.engine,
    startLocalMicCapture,
    stopLocalMicCapture,
    startRecognition,
    stopAllCapture,
  ]);

  // Synchronize live controller flags into active desktop PCM capture.
  useEffect(() => {
    micCaptureRef.current?.setAgentSpeaking(state.phase === "speaking");
  }, [state.phase]);

  useEffect(() => {
    micCaptureRef.current?.setInputMode(state.inputMode);
  }, [state.inputMode]);

  useEffect(() => {
    micCaptureRef.current?.setPushToTalkActive(state.isPushToTalkPressed);
  }, [state.isPushToTalkPressed]);

  useEffect(() => {
    if (disabled && controller.getState().enabled) {
      controller.stop();
    }
  }, [disabled, controller]);

  const refreshModelStatus = useCallback(async () => {
    if (setupBusyRef.current) return;
    setupBusyRef.current = true;
    setSetupBusy(true);
    try {
      const readiness = await invokeVoiceModelStatus(modelsDir);
      if (!mountedRef.current || !readiness || typeof readiness !== "object") return;
      const summary = toVoiceModelReadinessSummary(readiness);
      controller.dispatch({
        type: "SET_MODEL_READINESS",
        readiness: summary,
      });
      if (summary.localOnnxReady) {
        setSetupNote(null);
      }
    } catch {
      // Keep OS Speech fallback when desktop voice model inspection is unavailable.
    } finally {
      setupBusyRef.current = false;
      if (mountedRef.current) {
        setSetupBusy(false);
      }
    }
  }, [controller, modelsDir]);

  const setupModels = useCallback(async () => {
    if (setupBusyRef.current) return;
    setupBusyRef.current = true;
    setSetupBusy(true);
    try {
      const result = await invokePrepareVoiceModelsDirectory(modelsDir);
      if (!mountedRef.current || !result || typeof result !== "object") return;
      const summary = toVoiceModelReadinessSummary(result.readiness);
      controller.dispatch({
        type: "SET_MODEL_READINESS",
        readiness: summary,
      });
      if (summary.localOnnxReady) {
        setSetupNote("Local ONNX models and runtime verified and active.");
      } else if (summary.vadReady && summary.sttReady && summary.runnerAvailable === false) {
        setSetupNote(
          "ONNX weights verified, but `sherpa-onnx-offline` runtime binary was not found — using OS speech fallback.",
        );
      } else {
        setSetupNote(
          `Models folder ready (${result.modelsRoot}) — using OS speech fallback until ONNX weights are installed.`,
        );
      }
    } catch (err) {
      if (!mountedRef.current) return;
      const message =
        typeof err === "string"
          ? err
          : err instanceof Error
            ? err.message
            : "Could not prepare local ONNX models folder.";
      setSetupNote(message);
    } finally {
      setupBusyRef.current = false;
      if (mountedRef.current) {
        setSetupBusy(false);
      }
    }
  }, [controller, modelsDir]);

  const transcribePcmChunk = useCallback(
    (
      audioBase64: string,
      sampleRateHz = 16_000,
      captureGen?: number,
    ): Promise<VoiceUtteranceBridgeResult | null> => {
      const requestGen = captureGen ?? captureGenRef.current;
      const run = async (): Promise<VoiceUtteranceBridgeResult | null> => {
        if (!mountedRef.current || captureGenRef.current !== requestGen) return null;
        const current = controller.getState();
        if (!current.enabled || current.isMuted) return null;
        try {
          const result = await invokeTranscribeVoiceUtterance({
            audioBase64,
            sampleRateHz,
            agentSpeaking: current.phase === "speaking",
            modelsDir,
          });
          if (!mountedRef.current || captureGenRef.current !== requestGen) return null;
          const afterState = controller.getState();
          if (!afterState.enabled || afterState.isMuted) return null;
          if (!result || typeof result !== "object") return null;

          controller.dispatch({ type: "INPUT_LEVEL", level: result.rmsLevel });

          if (result.bargeInDetected) {
            controller.handleUserSpeechOnset(1);
          }

          if (result.fallbackToBrowser) {
            stopLocalMicCapture();
            controller.dispatch({ type: "SET_ENGINE", engine: "os-speech" });
            if (result.fallbackReason) {
              setSetupNote(result.fallbackReason);
            }
            if (
              !recognitionRef.current &&
              controller.getState().enabled &&
              !controller.getState().isMuted
            ) {
              startRecognition();
            }
            return result;
          }

          if (result.transcript?.trim()) {
            controller.dispatch({ type: "SET_ENGINE", engine: "local-onnx" });
            controller.handleFinalTranscript(result.transcript.trim());
          }
          return result;
        } catch {
          if (!mountedRef.current || captureGenRef.current !== requestGen) return null;
          // Keep browser SpeechRecognition fallback active if local audio bridge fails.
          stopLocalMicCapture();
          controller.dispatch({ type: "SET_ENGINE", engine: "os-speech" });
          if (
            !recognitionRef.current &&
            controller.getState().enabled &&
            !controller.getState().isMuted
          ) {
            startRecognition();
          }
          return null;
        }
      };

      const chained = transcribeQueueRef.current.then(run, run);
      transcribeQueueRef.current = chained.catch(() => null);
      return chained;
    },
    [controller, modelsDir, startRecognition, stopLocalMicCapture],
  );
  transcribePcmChunkRef.current = transcribePcmChunk;

  const speakAgentReply = useCallback(
    async (text: string, toolCalls?: readonly AgentToolCallLike[]) => {
      if (!controller.getState().enabled) return;
      const directives = extractSpeakDirectives({ text, toolCalls });
      let chunks: string[] = [];

      if (directives.length > 0) {
        chunks = directives.map((directive) => directive.text).filter(Boolean);
      } else {
        try {
          const formatted = await invokeFormatVoiceSpeakOutput(text);
          if (formatted && Array.isArray(formatted.chunks) && formatted.chunks.length > 0) {
            chunks = formatted.chunks;
          } else if (formatted?.spokenText?.trim()) {
            chunks = [formatted.spokenText.trim()];
          }
        } catch {
          // Fall back to lightweight client-side speech preview sanitizer.
        }
        if (chunks.length === 0) {
          const preview = sanitizeSpeechPreview(text);
          if (preview) chunks = [preview];
        }
      }

      if (!mountedRef.current || !controller.getState().enabled || chunks.length === 0) return;
      playbackCounterRef.current += 1;
      controller.handleAgentSpeak(`voice-tts-${playbackCounterRef.current}`, chunks);
    },
    [controller],
  );

  // Automatically speak newly completed assistant turns while Voice Mode is active.
  useEffect(() => {
    if (!state.enabled) {
      lastSpokenReplyKeyRef.current = null;
      return;
    }
    const latest = latestCompletedAssistantReply(turns);
    if (!latest) return;
    if (lastSpokenReplyKeyRef.current === null) {
      lastSpokenReplyKeyRef.current = latest.key;
      return;
    }
    if (latest.key === lastSpokenReplyKeyRef.current) return;
    lastSpokenReplyKeyRef.current = latest.key;
    void speakAgentReply(latest.text);
  }, [turns, state.enabled, speakAgentReply]);

  const toggleActive = useCallback(() => {
    if (disabled) return;
    const current = controller.getState();
    if (current.enabled) {
      controller.stop();
    } else {
      setOpen(true);
      controller.start();
      void refreshModelStatus();
    }
  }, [disabled, controller, refreshModelStatus]);

  const toggleOpen = useCallback(() => {
    if (disabled) return;
    setOpen((wasOpen) => {
      if (wasOpen) {
        if (controller.getState().enabled) {
          controller.stop();
        }
        return false;
      }
      if (!controller.getState().enabled) {
        controller.start();
        void refreshModelStatus();
      }
      return true;
    });
  }, [disabled, controller, refreshModelStatus]);

  const toggleMute = useCallback(() => {
    const next = controller.toggleMute();
    if (next.isMuted) {
      stopAllCapture();
    } else if (next.enabled) {
      if (next.engine === "local-onnx") {
        startLocalMicCapture();
      } else {
        startRecognition();
      }
    }
  }, [controller, startLocalMicCapture, startRecognition, stopAllCapture]);

  const interrupt = useCallback(() => {
    controller.interrupt(true);
  }, [controller]);

  const setInputMode = useCallback(
    (mode: VoiceInputMode) => {
      controller.setInputMode(mode);
      micCaptureRef.current?.setInputMode(mode);
    },
    [controller],
  );

  const pushToTalkDown = useCallback(() => {
    controller.pushToTalkDown();
    micCaptureRef.current?.setPushToTalkActive(true);
  }, [controller]);

  const pushToTalkUp = useCallback(() => {
    const prev = controller.getState();
    const shouldFlushLocal =
      prev.enabled && !prev.isMuted && prev.isPushToTalkPressed && prev.engine === "local-onnx";
    controller.pushToTalkUp();
    micCaptureRef.current?.setPushToTalkActive(false);
    if (shouldFlushLocal) {
      micCaptureRef.current?.flush();
    }
  }, [controller]);

  return {
    open,
    state,
    controller,
    setupBusy,
    setupNote,
    toggleOpen,
    toggleActive,
    toggleMute,
    interrupt,
    setInputMode,
    pushToTalkDown,
    pushToTalkUp,
    refreshModelStatus,
    setupModels,
    transcribePcmChunk,
    speakAgentReply,
  };
}

export function VoiceModeToggleButton({
  session,
  disabled = false,
}: {
  session: VoiceModeSession;
  disabled?: boolean;
}) {
  const active = session.state.enabled;
  return (
    <WithTooltip label={active ? "End full-duplex voice mode" : "Full-duplex voice mode"}>
      <Button
        type="button"
        size="icon-sm"
        variant="ghost"
        disabled={disabled}
        aria-pressed={active}
        aria-label={active ? "End voice mode" : "Toggle full-duplex voice mode"}
        data-testid="composer-voice-mode-toggle"
        className={cn(
          "shrink-0 transition-colors",
          active
            ? "bg-accent/15 text-accent ring-1 ring-inset ring-accent/30 hover:bg-accent/20 hover:text-accent"
            : "text-muted-foreground hover:bg-surface-hover hover:text-foreground",
        )}
        onClick={session.toggleOpen}
      >
        <Radio className="size-3.5" aria-hidden="true" />
      </Button>
    </WithTooltip>
  );
}

export function VoiceModeTray({ session }: { session: VoiceModeSession }) {
  if (!session.open && !session.state.enabled) return null;
  return (
    <VoiceModeBar
      state={session.state}
      setupBusy={session.setupBusy}
      setupNote={session.setupNote}
      onToggleActive={session.toggleActive}
      onToggleMute={session.toggleMute}
      onInterrupt={session.interrupt}
      onChangeInputMode={session.setInputMode}
      onPushToTalkDown={session.pushToTalkDown}
      onPushToTalkUp={session.pushToTalkUp}
      onRefreshModels={() => void session.refreshModelStatus()}
      onSetupModels={() => void session.setupModels()}
      onClose={session.toggleOpen}
      className="mb-2"
    />
  );
}
