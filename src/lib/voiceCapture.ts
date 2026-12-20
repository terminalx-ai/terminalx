/**
 * Desktop Local ONNX Microphone Capture & PCM16 Utterance Endpointing.
 *
 * Captures mono microphone audio via Web Audio (`AudioWorkletNode` with
 * `ScriptProcessorNode` fallback for older WebKitGTK / test runtimes),
 * resamples to 16 kHz mono PCM16, performs deterministic VAD endpointing
 * (hands-free onset confirmation, hangover silence, pre-roll preservation,
 * and elevated barge-in thresholds during agent TTS playback) or push-to-talk
 * buffering, and emits base64-encoded PCM16 utterances ready for the Rust
 * `transcribe_voice_utterance` command.
 */
import type { VoiceInputMode } from "./voiceMode";

export const VOICE_CAPTURE_SAMPLE_RATE_HZ = 16_000;
export const VOICE_CAPTURE_VAD_WINDOW_SAMPLES = 512; // 32 ms at 16 kHz
export const VOICE_CAPTURE_WORKLET_NAME = "terminalx-voice-capture-processor";
export const VOICE_CAPTURE_WORKLET_URL = "/voice-capture-worklet.js";

export interface VoiceCollectorConfig {
  sampleRateHz?: number;
  windowSamples?: number;
  speechRmsThreshold?: number;
  bargeInRmsThreshold?: number;
  confirmMs?: number;
  bargeInConfirmMs?: number;
  hangoverSilenceMs?: number;
  minUtteranceMs?: number;
  maxUtteranceMs?: number;
  preRollMs?: number;
}

export interface CapturedVoiceUtterance {
  pcm16: Int16Array;
  audioBase64: string;
  sampleRateHz: number;
  durationMs: number;
  rmsLevel: number;
  agentSpeaking: boolean;
}

export interface VoiceCollectorPushResult {
  rmsLevel: number;
  speechOnset: boolean;
  bargeIn: boolean;
  utterances: CapturedVoiceUtterance[];
}

export interface DesktopVoiceCapture {
  start(): Promise<void>;
  stop(): void;
  flush(): CapturedVoiceUtterance | null;
  setInputMode(mode: VoiceInputMode): void;
  setPushToTalkActive(active: boolean): void;
  setAgentSpeaking(speaking: boolean): void;
  setMuted(muted: boolean): void;
  isActive(): boolean;
}

export interface DesktopMicCaptureOptions {
  inputMode?: VoiceInputMode;
  pushToTalkActive?: boolean;
  agentSpeaking?: boolean;
  muted?: boolean;
  collectorConfig?: VoiceCollectorConfig;
  workletUrl?: string;
  onLevel?: (level: number) => void;
  onSpeechOnset?: (bargeIn: boolean) => void;
  onUtterance?: (utterance: CapturedVoiceUtterance) => void;
  onError?: (message: string) => void;
}

/**
 * Stateful linear mono resampler carrying the fractional sample position and
 * seam sample across audio callback chunks so resampled frames stay continuous.
 */
export class LinearResampler {
  private readonly srcRate: number;
  private readonly dstRate: number;
  private pos = 0;
  private carry: number | null = null;

  constructor(sourceSampleRate: number, targetSampleRate = VOICE_CAPTURE_SAMPLE_RATE_HZ) {
    this.srcRate = sourceSampleRate;
    this.dstRate = targetSampleRate;
  }

  reset(): void {
    this.pos = 0;
    this.carry = null;
  }

  push(mono: Float32Array): Float32Array {
    if (mono.length === 0) return new Float32Array(0);
    const step = this.srcRate / this.dstRate;
    if (
      !Number.isFinite(step) ||
      step <= 0 ||
      Math.abs(this.srcRate - this.dstRate) < 1
    ) {
      return new Float32Array(mono);
    }

    const hasCarry = this.carry !== null;
    const srcLen = mono.length + (hasCarry ? 1 : 0);
    const src = new Float32Array(srcLen);
    if (hasCarry) {
      src[0] = this.carry!;
      src.set(mono, 1);
    } else {
      src.set(mono, 0);
    }

    const estimated = Math.max(1, Math.ceil(srcLen / step) + 2);
    const out = new Float32Array(estimated);
    let outIdx = 0;
    let pos = this.pos;

    while (pos + 1 < srcLen) {
      const idx = Math.floor(pos);
      const frac = pos - idx;
      const sample = src[idx] + (src[idx + 1] - src[idx]) * frac;
      if (outIdx < out.length) {
        out[outIdx] = sample;
        outIdx += 1;
      }
      pos += step;
    }

    const lastIdx = srcLen - 1;
    this.carry = src[lastIdx];
    this.pos = pos - lastIdx;
    return out.subarray(0, outIdx);
  }
}

/** One-shot helper resampling a mono Float32 buffer to 16 kHz. */
export function resampleTo16kMono(
  input: Float32Array,
  sourceSampleRate: number,
): Float32Array {
  return new LinearResampler(sourceSampleRate, VOICE_CAPTURE_SAMPLE_RATE_HZ).push(input);
}

/** Converts normalized Float32 audio (`[-1, 1]`) into signed 16-bit PCM samples. */
export function float32ToPcm16(samples: Float32Array): Int16Array {
  const out = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i += 1) {
    const raw = samples[i];
    if (!Number.isFinite(raw)) {
      out[i] = 0;
      continue;
    }
    const clamped = Math.max(-1, Math.min(1, raw));
    out[i] = clamped < 0 ? Math.round(clamped * 32_768) : Math.round(clamped * 32_767);
  }
  return out;
}

/** Computes normalized RMS energy in `[0, 1]` matching `voice_duplex::pcm16_rms`. */
export function computePcm16Rms(samples: Int16Array): number {
  if (samples.length === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const norm = samples[i] / 32_768;
    sumSq += norm * norm;
  }
  const rms = Math.sqrt(sumSq / samples.length);
  return Math.max(0, Math.min(1, rms));
}

/** Encodes little-endian signed 16-bit PCM samples into standard base64. */
export function pcm16ToBase64(samples: Int16Array): string {
  const byteLength = samples.length * 2;
  const bytes = new Uint8Array(byteLength);
  for (let i = 0; i < samples.length; i += 1) {
    const value = samples[i];
    bytes[i * 2] = value & 0xff;
    bytes[i * 2 + 1] = (value >> 8) & 0xff;
  }

  if (typeof btoa === "function") {
    const chunkSize = 8192;
    let binary = "";
    for (let offset = 0; offset < bytes.length; offset += chunkSize) {
      const slice = bytes.subarray(offset, Math.min(offset + chunkSize, bytes.length));
      binary += String.fromCharCode(...slice);
    }
    return btoa(binary);
  }

  // Fallback for Node runtimes without global `btoa`.
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
}

function concatInt16(chunks: readonly Int16Array[], totalSamples: number): Int16Array {
  const merged = new Int16Array(totalSamples);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return merged;
}

type CollectorPhase = "idle" | "confirming" | "speaking" | "hangover";

/**
 * Deterministic PCM16 frame collector & VAD endpointer for desktop local voice.
 *
 * Mirrors the Rust `VadEndpointDetector` defaults (16 kHz, 512-sample / 32 ms
 * frames, 0.018 normal RMS threshold, 0.032 barge-in RMS threshold, 160 ms
 * confirm, 128 ms barge-in confirm, 700 ms hangover silence, 250 ms minimum
 * utterance duration) while preserving a pre-roll buffer so initial phonemes
 * before onset confirmation are never clipped.
 */
export class VoiceUtteranceCollector {
  private readonly sampleRateHz: number;
  private readonly windowSamples: number;
  private readonly frameMs: number;
  private readonly speechRmsThreshold: number;
  private readonly bargeInRmsThreshold: number;
  private readonly confirmMs: number;
  private readonly bargeInConfirmMs: number;
  private readonly hangoverSilenceMs: number;
  private readonly minUtteranceMs: number;
  private readonly maxUtteranceSamples: number;
  private readonly maxPreRollSamples: number;

  private mode: VoiceInputMode = "hands-free";
  private pushToTalkActive = false;
  private agentSpeaking = false;
  private muted = false;

  private phase: CollectorPhase = "idle";
  private onsetDurationMs = 0;
  private speechDurationMs = 0;
  private silenceDurationMs = 0;
  private bargeInCandidate = false;
  private bargeInEmitted = false;
  private utteranceStartedDuringAgentSpeech = false;

  private pendingSamples: number[] = [];
  private preRollChunks: Int16Array[] = [];
  private preRollSamples = 0;
  private confirmingChunks: Int16Array[] = [];
  private confirmingSamples = 0;
  private utteranceChunks: Int16Array[] = [];
  private utteranceSamples = 0;

  constructor(config: VoiceCollectorConfig = {}) {
    this.sampleRateHz = Math.max(8_000, config.sampleRateHz ?? VOICE_CAPTURE_SAMPLE_RATE_HZ);
    this.windowSamples = Math.max(1, config.windowSamples ?? VOICE_CAPTURE_VAD_WINDOW_SAMPLES);
    this.frameMs = Math.max(1, Math.round((this.windowSamples * 1_000) / this.sampleRateHz));
    this.speechRmsThreshold = config.speechRmsThreshold ?? 0.018;
    this.bargeInRmsThreshold = config.bargeInRmsThreshold ?? 0.032;
    this.confirmMs = config.confirmMs ?? 160;
    this.bargeInConfirmMs = config.bargeInConfirmMs ?? 128;
    this.hangoverSilenceMs = config.hangoverSilenceMs ?? 700;
    this.minUtteranceMs = config.minUtteranceMs ?? 250;
    const maxUtteranceMs = config.maxUtteranceMs ?? 30_000;
    this.maxUtteranceSamples = Math.max(
      this.windowSamples,
      Math.round((this.sampleRateHz * maxUtteranceMs) / 1_000),
    );
    const preRollMs = config.preRollMs ?? 320;
    this.maxPreRollSamples = Math.max(
      0,
      Math.round((this.sampleRateHz * preRollMs) / 1_000),
    );
  }

  setMode(mode: VoiceInputMode): void {
    if (this.mode === mode) return;
    this.mode = mode;
    this.pushToTalkActive = false;
    this.reset();
  }

  setPushToTalkActive(active: boolean): void {
    if (this.pushToTalkActive === active) return;
    this.pushToTalkActive = active;
    if (active && this.mode === "push-to-talk") {
      this.clearUtteranceBuffer();
      this.utteranceStartedDuringAgentSpeech = this.agentSpeaking;
    }
  }

  setAgentSpeaking(speaking: boolean): void {
    this.agentSpeaking = speaking;
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    if (muted) {
      this.reset();
    }
  }

  reset(): void {
    this.phase = "idle";
    this.onsetDurationMs = 0;
    this.speechDurationMs = 0;
    this.silenceDurationMs = 0;
    this.bargeInCandidate = false;
    this.bargeInEmitted = false;
    this.utteranceStartedDuringAgentSpeech = false;
    this.pendingSamples = [];
    this.preRollChunks = [];
    this.preRollSamples = 0;
    this.confirmingChunks = [];
    this.confirmingSamples = 0;
    this.clearUtteranceBuffer();
  }

  pushPcm16(samples: Int16Array): VoiceCollectorPushResult {
    if (this.muted || samples.length === 0) {
      return { rmsLevel: 0, speechOnset: false, bargeIn: false, utterances: [] };
    }

    if (this.mode === "push-to-talk") {
      if (!this.pushToTalkActive) {
        return { rmsLevel: 0, speechOnset: false, bargeIn: false, utterances: [] };
      }
      const rms = computePcm16Rms(samples);
      this.appendUtteranceChunk(new Int16Array(samples));
      const utterances: CapturedVoiceUtterance[] = [];
      if (this.utteranceSamples >= this.maxUtteranceSamples) {
        const finalized = this.buildUtterance(this.utteranceStartedDuringAgentSpeech);
        if (finalized) utterances.push(finalized);
        this.clearUtteranceBuffer();
      }
      return { rmsLevel: rms, speechOnset: false, bargeIn: false, utterances };
    }

    const overallRms = computePcm16Rms(samples);
    for (let i = 0; i < samples.length; i += 1) {
      this.pendingSamples.push(samples[i]);
    }

    let speechOnset = false;
    let bargeIn = false;
    const utterances: CapturedVoiceUtterance[] = [];

    while (this.pendingSamples.length >= this.windowSamples) {
      const frameArr = this.pendingSamples.splice(0, this.windowSamples);
      const frame = Int16Array.from(frameArr);
      const frameRms = computePcm16Rms(frame);
      const threshold = this.agentSpeaking
        ? this.bargeInRmsThreshold
        : this.speechRmsThreshold;
      const isSpeech = frameRms >= threshold;

      if (this.phase === "idle") {
        if (isSpeech) {
          this.bargeInCandidate = this.agentSpeaking;
          this.onsetDurationMs = this.frameMs;
          this.confirmingChunks = [frame];
          this.confirmingSamples = frame.length;
          const requiredConfirm = this.bargeInCandidate
            ? this.bargeInConfirmMs
            : this.confirmMs;
          if (this.onsetDurationMs >= requiredConfirm) {
            const triggeredBargeIn = this.promoteToSpeaking();
            speechOnset = true;
            if (triggeredBargeIn) bargeIn = true;
          } else {
            this.phase = "confirming";
          }
        } else {
          this.pushPreRoll(frame);
        }
      } else if (this.phase === "confirming") {
        if (!isSpeech) {
          for (const chunk of this.confirmingChunks) {
            this.pushPreRoll(chunk);
          }
          this.pushPreRoll(frame);
          this.confirmingChunks = [];
          this.confirmingSamples = 0;
          this.onsetDurationMs = 0;
          this.bargeInCandidate = false;
          this.phase = "idle";
        } else {
          this.bargeInCandidate = this.bargeInCandidate || this.agentSpeaking;
          this.confirmingChunks.push(frame);
          this.confirmingSamples += frame.length;
          this.onsetDurationMs += this.frameMs;
          const requiredConfirm = this.bargeInCandidate
            ? this.bargeInConfirmMs
            : this.confirmMs;
          if (this.onsetDurationMs >= requiredConfirm) {
            const triggeredBargeIn = this.promoteToSpeaking();
            speechOnset = true;
            if (triggeredBargeIn) bargeIn = true;
          }
        }
      } else if (this.phase === "speaking") {
        this.appendUtteranceChunk(frame);
        if (isSpeech) {
          this.speechDurationMs += this.frameMs;
          if (this.agentSpeaking && !this.bargeInEmitted) {
            this.bargeInEmitted = true;
            this.utteranceStartedDuringAgentSpeech = true;
            bargeIn = true;
          }
        } else if (this.hangoverSilenceMs <= 0) {
          const finished = this.finalizeHandsFreeUtterance();
          if (finished) utterances.push(finished);
        } else {
          this.phase = "hangover";
          this.silenceDurationMs = this.frameMs;
        }
        if (this.utteranceSamples >= this.maxUtteranceSamples) {
          const finished = this.finalizeHandsFreeUtterance();
          if (finished) utterances.push(finished);
        }
      } else if (this.phase === "hangover") {
        this.appendUtteranceChunk(frame);
        if (isSpeech) {
          this.speechDurationMs += this.frameMs;
          this.silenceDurationMs = 0;
          if (this.agentSpeaking && !this.bargeInEmitted) {
            this.bargeInEmitted = true;
            this.utteranceStartedDuringAgentSpeech = true;
            bargeIn = true;
          }
          this.phase = "speaking";
        } else {
          this.silenceDurationMs += this.frameMs;
          if (
            this.silenceDurationMs >= this.hangoverSilenceMs ||
            this.utteranceSamples >= this.maxUtteranceSamples
          ) {
            const finished = this.finalizeHandsFreeUtterance();
            if (finished) utterances.push(finished);
          }
        }
      }
    }

    return { rmsLevel: overallRms, speechOnset, bargeIn, utterances };
  }

  /**
   * Flushes any buffered speech utterance (primarily on push-to-talk release
   * or manual flush). Returns `null` if nothing usable is buffered.
   */
  flush(): CapturedVoiceUtterance | null {
    if (this.mode === "push-to-talk") {
      if (this.utteranceSamples === 0) return null;
      const result = this.buildUtterance(this.utteranceStartedDuringAgentSpeech);
      this.clearUtteranceBuffer();
      this.utteranceStartedDuringAgentSpeech = false;
      return result;
    }

    if (this.phase === "speaking" || this.phase === "hangover") {
      return this.finalizeHandsFreeUtterance();
    }
    this.reset();
    return null;
  }

  private pushPreRoll(frame: Int16Array): void {
    if (this.maxPreRollSamples <= 0) return;
    this.preRollChunks.push(frame);
    this.preRollSamples += frame.length;
    while (this.preRollSamples > this.maxPreRollSamples && this.preRollChunks.length > 0) {
      const dropped = this.preRollChunks.shift()!;
      this.preRollSamples -= dropped.length;
    }
  }

  private promoteToSpeaking(): boolean {
    const triggeredBargeIn = this.bargeInCandidate || this.agentSpeaking;
    this.clearUtteranceBuffer();
    for (const chunk of this.preRollChunks) {
      this.appendUtteranceChunk(chunk);
    }
    for (const chunk of this.confirmingChunks) {
      this.appendUtteranceChunk(chunk);
    }
    this.preRollChunks = [];
    this.preRollSamples = 0;
    this.confirmingChunks = [];
    this.confirmingSamples = 0;

    this.phase = "speaking";
    this.speechDurationMs = this.onsetDurationMs;
    this.onsetDurationMs = 0;
    this.silenceDurationMs = 0;
    this.bargeInEmitted = triggeredBargeIn;
    this.utteranceStartedDuringAgentSpeech = triggeredBargeIn;
    this.bargeInCandidate = false;
    return triggeredBargeIn;
  }

  private appendUtteranceChunk(frame: Int16Array): void {
    const remaining = this.maxUtteranceSamples - this.utteranceSamples;
    if (remaining <= 0) return;
    const slice = frame.length <= remaining ? frame : frame.subarray(0, remaining);
    this.utteranceChunks.push(slice);
    this.utteranceSamples += slice.length;
  }

  private finalizeHandsFreeUtterance(): CapturedVoiceUtterance | null {
    const accepted =
      this.speechDurationMs >= this.minUtteranceMs && this.utteranceSamples > 0;
    const result = accepted
      ? this.buildUtterance(this.utteranceStartedDuringAgentSpeech)
      : null;

    this.phase = "idle";
    this.onsetDurationMs = 0;
    this.speechDurationMs = 0;
    this.silenceDurationMs = 0;
    this.bargeInCandidate = false;
    this.bargeInEmitted = false;
    this.utteranceStartedDuringAgentSpeech = false;
    this.clearUtteranceBuffer();
    return result;
  }

  private buildUtterance(agentSpeaking: boolean): CapturedVoiceUtterance | null {
    if (this.utteranceSamples === 0) return null;
    const pcm16 = concatInt16(this.utteranceChunks, this.utteranceSamples);
    const durationMs = Math.round((pcm16.length * 1_000) / this.sampleRateHz);
    return {
      pcm16,
      audioBase64: pcm16ToBase64(pcm16),
      sampleRateHz: this.sampleRateHz,
      durationMs,
      rmsLevel: computePcm16Rms(pcm16),
      agentSpeaking,
    };
  }

  private clearUtteranceBuffer(): void {
    this.utteranceChunks = [];
    this.utteranceSamples = 0;
  }
}

function getAudioContextCtor(): (new (contextOptions?: AudioContextOptions) => AudioContext) | null {
  if (typeof window === "undefined") return null;
  const win = window as unknown as {
    AudioContext?: new (contextOptions?: AudioContextOptions) => AudioContext;
    webkitAudioContext?: new (contextOptions?: AudioContextOptions) => AudioContext;
  };
  return win.AudioContext ?? win.webkitAudioContext ?? null;
}

/**
 * Creates a desktop microphone capture controller powered by Web Audio
 * (`AudioWorkletNode` with `ScriptProcessorNode` fallback) that streams
 * 16 kHz mono PCM16 frames through [`VoiceUtteranceCollector`].
 */
export function createDesktopMicCapture(
  options: DesktopMicCaptureOptions = {},
): DesktopVoiceCapture {
  const collector = new VoiceUtteranceCollector(options.collectorConfig);
  if (options.inputMode) collector.setMode(options.inputMode);
  if (options.pushToTalkActive) collector.setPushToTalkActive(true);
  if (options.agentSpeaking) collector.setAgentSpeaking(true);
  if (options.muted) collector.setMuted(true);

  const workletUrl = options.workletUrl ?? VOICE_CAPTURE_WORKLET_URL;

  let active = false;
  let generation = 0;
  let stream: MediaStream | null = null;
  let audioCtx: AudioContext | null = null;
  let sourceNode: MediaStreamAudioSourceNode | null = null;
  let workletNode: AudioWorkletNode | null = null;
  let scriptNode: ScriptProcessorNode | null = null;
  let silentSink: GainNode | null = null;
  let resampler: LinearResampler | null = null;

  function handleFloatChunk(rawMono: Float32Array): void {
    if (!active || !resampler) return;
    const resampled = resampler.push(rawMono);
    if (resampled.length === 0) return;
    const pcm16 = float32ToPcm16(resampled);
    const result = collector.pushPcm16(pcm16);
    options.onLevel?.(result.rmsLevel);
    if (result.speechOnset || result.bargeIn) {
      options.onSpeechOnset?.(result.bargeIn);
    }
    for (const utterance of result.utterances) {
      options.onUtterance?.(utterance);
    }
  }

  function cleanupNodes(): void {
    if (workletNode) {
      try {
        workletNode.port.onmessage = null;
        workletNode.disconnect();
      } catch {
        // Ignore AudioNode disconnect errors during teardown.
      }
      workletNode = null;
    }
    if (scriptNode) {
      try {
        scriptNode.onaudioprocess = null;
        scriptNode.disconnect();
      } catch {
        // Ignore ScriptProcessorNode disconnect errors during teardown.
      }
      scriptNode = null;
    }
    if (sourceNode) {
      try {
        sourceNode.disconnect();
      } catch {
        // Ignore MediaStreamAudioSourceNode disconnect errors during teardown.
      }
      sourceNode = null;
    }
    if (silentSink) {
      try {
        silentSink.disconnect();
      } catch {
        // Ignore GainNode disconnect errors during teardown.
      }
      silentSink = null;
    }
    if (stream) {
      for (const track of stream.getTracks()) {
        try {
          track.stop();
        } catch {
          // Ignore track stop errors during teardown.
        }
      }
      stream = null;
    }
    if (audioCtx) {
      const ctx = audioCtx;
      audioCtx = null;
      try {
        void ctx.close();
      } catch {
        // Ignore AudioContext close errors during teardown.
      }
    }
    resampler = null;
  }

  function stop(): void {
    generation += 1;
    active = false;
    collector.reset();
    cleanupNodes();
  }

  async function start(): Promise<void> {
    if (active) return;
    cleanupNodes();
    const startGen = ++generation;

    const mediaDevices =
      typeof navigator !== "undefined" ? navigator.mediaDevices : undefined;
    const AudioCtxCtor = getAudioContextCtor();
    if (!mediaDevices?.getUserMedia || !AudioCtxCtor) {
      const msg =
        "Desktop microphone capture API is unavailable in this environment — using OS speech fallback.";
      options.onError?.(msg);
      throw new Error(msg);
    }

    let acquiredStream: MediaStream;
    try {
      acquiredStream = await mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          sampleRate: { ideal: VOICE_CAPTURE_SAMPLE_RATE_HZ },
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
        video: false,
      });
    } catch (err) {
      if (startGen !== generation) {
        return;
      }
      const detail = err instanceof Error ? err.message : String(err);
      const msg = `Microphone capture could not start (${detail}) — using OS speech fallback.`;
      options.onError?.(msg);
      throw new Error(msg);
    }

    if (startGen !== generation) {
      for (const track of acquiredStream.getTracks()) {
        try {
          track.stop();
        } catch {
          // Ignore late cancellation cleanup errors.
        }
      }
      return;
    }

    // Register stream immediately so stop()/unmount during subsequent awaits can release it.
    stream = acquiredStream;

    let ctx: AudioContext;
    try {
      try {
        ctx = new AudioCtxCtor({ sampleRate: VOICE_CAPTURE_SAMPLE_RATE_HZ });
      } catch {
        ctx = new AudioCtxCtor();
      }
      // Register AudioContext before awaiting resume() so stop() can close it immediately
      // and any resume() rejection closes the context instead of leaking it.
      audioCtx = ctx;
      if (ctx.state === "suspended" && typeof ctx.resume === "function") {
        await ctx.resume();
      }
    } catch (err) {
      cleanupNodes();
      if (startGen !== generation) {
        return;
      }
      const detail = err instanceof Error ? err.message : String(err);
      const msg = `Audio context could not start (${detail}) — using OS speech fallback.`;
      options.onError?.(msg);
      throw new Error(msg);
    }

    if (startGen !== generation) {
      cleanupNodes();
      return;
    }

    resampler = new LinearResampler(
      ctx.sampleRate || VOICE_CAPTURE_SAMPLE_RATE_HZ,
      VOICE_CAPTURE_SAMPLE_RATE_HZ,
    );
    collector.reset();

    try {
      sourceNode = ctx.createMediaStreamSource(acquiredStream);
      // Keep the audio graph active without ever echoing microphone input to speakers.
      silentSink = ctx.createGain();
      silentSink.gain.value = 0;
      silentSink.connect(ctx.destination);
    } catch (err) {
      cleanupNodes();
      if (startGen !== generation) {
        return;
      }
      const detail = err instanceof Error ? err.message : String(err);
      const msg = `Audio capture graph could not start (${detail}) — using OS speech fallback.`;
      options.onError?.(msg);
      throw new Error(msg);
    }

    let attachedWorklet = false;
    const WorkletNodeCtor =
      typeof window !== "undefined"
        ? (window as unknown as { AudioWorkletNode?: typeof AudioWorkletNode }).AudioWorkletNode
        : undefined;

    if (ctx.audioWorklet && typeof ctx.audioWorklet.addModule === "function" && WorkletNodeCtor) {
      try {
        await ctx.audioWorklet.addModule(workletUrl);
        if (startGen !== generation) {
          cleanupNodes();
          return;
        }
        const node = new WorkletNodeCtor(ctx, VOICE_CAPTURE_WORKLET_NAME, {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          channelCount: 1,
        });
        node.port.onmessage = (event: MessageEvent<Float32Array | ArrayBuffer>) => {
          const data = event.data;
          if (data instanceof Float32Array) {
            handleFloatChunk(data);
          } else if (data instanceof ArrayBuffer) {
            handleFloatChunk(new Float32Array(data));
          }
        };
        sourceNode.connect(node);
        node.connect(silentSink);
        workletNode = node;
        attachedWorklet = true;
      } catch {
        if (startGen !== generation) {
          cleanupNodes();
          return;
        }
        // Fall back cleanly to ScriptProcessorNode if AudioWorklet is unavailable.
      }
    }

    if (startGen !== generation) {
      cleanupNodes();
      return;
    }

    if (!attachedWorklet) {
      if (typeof ctx.createScriptProcessor !== "function") {
        cleanupNodes();
        const msg =
          "Audio capture processor is unavailable in this webview — using OS speech fallback.";
        options.onError?.(msg);
        throw new Error(msg);
      }
      const processor = ctx.createScriptProcessor(2048, 1, 1);
      processor.onaudioprocess = (event: AudioProcessingEvent) => {
        const channel = event.inputBuffer.getChannelData(0);
        handleFloatChunk(channel);
      };
      sourceNode.connect(processor);
      processor.connect(silentSink);
      scriptNode = processor;
    }

    active = true;
  }

  return {
    start,
    stop,
    flush() {
      const utterance = collector.flush();
      if (utterance) {
        options.onUtterance?.(utterance);
      }
      return utterance;
    },
    setInputMode(mode: VoiceInputMode) {
      collector.setMode(mode);
    },
    setPushToTalkActive(pttActive: boolean) {
      collector.setPushToTalkActive(pttActive);
    },
    setAgentSpeaking(speaking: boolean) {
      collector.setAgentSpeaking(speaking);
    },
    setMuted(muted: boolean) {
      collector.setMuted(muted);
    },
    isActive() {
      return active;
    },
  };
}
