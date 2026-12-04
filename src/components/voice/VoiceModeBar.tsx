/**
 * Accessible Full-Duplex Voice Mode Control Bar (PRO-617).
 *
 * Displays:
 * - Live voice state badge (`Idle` / `Listening` / `Processing` / `Speaking` / `Interrupted`)
 * - Mic / Mute toggle and Hands-Free vs Push-to-Talk control
 * - Barge-in Interrupt button to immediately cancel active TTS playback
 * - Local ONNX vs OS Speech engine badge with model readiness tooltip
 */
import {
  AudioLines,
  Cpu,
  Hand,
  LoaderCircle,
  Mic,
  MicOff,
  Radio,
  Square,
  Volume2,
} from "@/icons";
import { Button } from "@/components/ui/button";
import { Chip } from "@/components/ui/chip";
import { cn } from "@/lib/cn";
import type {
  VoiceEngineKind,
  VoiceInputMode,
  VoiceModePhase,
  VoiceModeState,
} from "@/lib/voiceMode";

export interface VoiceModeBarProps {
  state: VoiceModeState;
  onToggleActive: () => void;
  onToggleMute: () => void;
  onInterrupt: () => void;
  onChangeInputMode?: (mode: VoiceInputMode) => void;
  onPushToTalkDown?: () => void;
  onPushToTalkUp?: () => void;
  className?: string;
}

const PHASE_META: Record<
  VoiceModePhase,
  { label: string; announcement: string; badgeClass: string; spin?: boolean }
> = {
  idle: {
    label: "Idle",
    announcement: "Voice mode idle",
    badgeClass: "border-hairline bg-well text-muted-foreground",
  },
  listening: {
    label: "Listening",
    announcement: "Voice mode listening for speech",
    badgeClass: "border-accent/30 bg-accent/10 text-accent",
  },
  processing: {
    label: "Processing",
    announcement: "Processing spoken request",
    badgeClass: "border-warning/30 bg-warning/10 text-warning",
    spin: true,
  },
  speaking: {
    label: "Speaking",
    announcement: "Agent speaking — interrupt anytime",
    badgeClass: "border-success/30 bg-success/10 text-success",
  },
  interrupted: {
    label: "Interrupted",
    announcement: "Agent speech interrupted by barge-in",
    badgeClass: "border-destructive/30 bg-destructive/10 text-destructive",
  },
};

function renderPhaseIcon(phase: VoiceModePhase) {
  switch (phase) {
    case "listening":
      return <AudioLines className="size-3.5" aria-hidden="true" />;
    case "processing":
      return <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />;
    case "speaking":
      return <Volume2 className="size-3.5" aria-hidden="true" />;
    case "interrupted":
      return <Hand className="size-3.5" aria-hidden="true" />;
    case "idle":
      return <Radio className="size-3.5" aria-hidden="true" />;
  }
}

function engineBadgeMeta(engine: VoiceEngineKind, state: VoiceModeState) {
  if (engine === "local-onnx") {
    const models = [
      state.modelReadiness.activeVadModelId,
      state.modelReadiness.activeSttModelId,
    ]
      .filter(Boolean)
      .join(" + ");
    return {
      label: "Local ONNX",
      title: models
        ? `Local ONNX runtime (${models})`
        : "Local ONNX VAD + STT engine",
      className: "border-accent/30 bg-accent/10 text-accent",
    };
  }
  return {
    label: "OS Speech",
    title: "Operating system speech recognition engine",
    className: "border-hairline bg-well text-muted-foreground",
  };
}

export function VoiceModeBar({
  state,
  onToggleActive,
  onToggleMute,
  onInterrupt,
  onChangeInputMode,
  onPushToTalkDown,
  onPushToTalkUp,
  className,
}: VoiceModeBarProps) {
  const phaseMeta = PHASE_META[state.phase];
  const engineMeta = engineBadgeMeta(state.engine, state);
  const canInterrupt =
    state.enabled && (state.phase === "speaking" || state.phase === "processing");
  const isPtt = state.inputMode === "push-to-talk";
  const levelPercent = Math.round(Math.max(0, Math.min(1, state.inputLevel)) * 100);

  const subtitle =
    state.error ??
    (state.interimTranscript
      ? state.interimTranscript
      : state.phase === "speaking" && state.lastSpokenText
        ? state.lastSpokenText
        : null);

  return (
    <section
      role="region"
      aria-label="Full-duplex voice mode"
      className={cn(
        "flex flex-wrap items-center justify-between gap-2 rounded-xl border border-hairline bg-surface px-3 py-2 text-xs text-foreground shadow-surface",
        className,
      )}
    >
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <Button
          variant={state.enabled ? "accent" : "outline"}
          size="sm"
          onClick={onToggleActive}
          aria-pressed={state.enabled}
          aria-label={state.enabled ? "Stop voice mode" : "Start voice mode"}
        >
          <Radio className="size-3.5" aria-hidden="true" />
          <span>{state.enabled ? "End Voice" : "Voice Mode"}</span>
        </Button>

        <Chip
          data-testid="voice-state-badge"
          className={cn("shrink-0 gap-1.5", phaseMeta.badgeClass)}
          aria-live="polite"
        >
          {renderPhaseIcon(state.phase)}
          <span>{phaseMeta.label}</span>
          <span className="sr-only">{phaseMeta.announcement}</span>
        </Chip>

        <Chip
          data-testid="voice-engine-badge"
          title={engineMeta.title}
          className={cn("shrink-0 gap-1", engineMeta.className)}
        >
          <Cpu className="size-3" aria-hidden="true" />
          <span>{engineMeta.label}</span>
        </Chip>

        {state.enabled && !state.isMuted && (
          <div
            role="meter"
            aria-label="Microphone input level"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={levelPercent}
            className="hidden h-1.5 w-14 overflow-hidden rounded-full bg-well sm:block"
          >
            <div
              className="h-full rounded-full bg-accent transition-[width] duration-75"
              style={{ width: `${levelPercent}%` }}
            />
          </div>
        )}

        {subtitle && (
          <p
            data-testid="voice-live-subtitle"
            className={cn(
              "min-w-0 truncate text-xs",
              state.error ? "text-destructive" : "text-muted-foreground",
            )}
          >
            {subtitle}
          </p>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        {onChangeInputMode && (
          <Button
            variant="ghost"
            size="xs"
            onClick={() =>
              onChangeInputMode(isPtt ? "hands-free" : "push-to-talk")
            }
            aria-pressed={isPtt}
            aria-label={
              isPtt
                ? "Switch to hands-free voice detection"
                : "Switch to push-to-talk mode"
            }
          >
            {isPtt ? "Push-to-Talk" : "Hands-Free"}
          </Button>
        )}

        {state.enabled && isPtt && (
          <Button
            variant={state.isPushToTalkPressed ? "accent" : "secondary"}
            size="sm"
            disabled={state.isMuted}
            onPointerDown={() => onPushToTalkDown?.()}
            onPointerUp={() => onPushToTalkUp?.()}
            onPointerLeave={() => {
              if (state.isPushToTalkPressed) onPushToTalkUp?.();
            }}
            onKeyDown={(event) => {
              if (event.key === " " || event.key === "Enter") {
                event.preventDefault();
                onPushToTalkDown?.();
              }
            }}
            onKeyUp={(event) => {
              if (event.key === " " || event.key === "Enter") {
                event.preventDefault();
                onPushToTalkUp?.();
              }
            }}
            aria-pressed={state.isPushToTalkPressed}
            aria-label="Hold to talk"
          >
            <Mic className="size-3.5" aria-hidden="true" />
            <span>{state.isPushToTalkPressed ? "Talking..." : "Hold to Talk"}</span>
          </Button>
        )}

        <Button
          variant={state.isMuted ? "destructive" : "secondary"}
          size="sm"
          onClick={onToggleMute}
          disabled={!state.enabled}
          aria-pressed={state.isMuted}
          aria-label={state.isMuted ? "Unmute microphone" : "Mute microphone"}
        >
          {state.isMuted ? (
            <MicOff className="size-3.5" aria-hidden="true" />
          ) : (
            <Mic className="size-3.5" aria-hidden="true" />
          )}
          <span>{state.isMuted ? "Muted" : "Mute"}</span>
        </Button>

        <Button
          variant={canInterrupt ? "destructive" : "outline"}
          size="sm"
          onClick={onInterrupt}
          disabled={!canInterrupt}
          aria-label="Interrupt agent speech"
        >
          <Square className="size-3.5" aria-hidden="true" />
          <span>Interrupt</span>
        </Button>
      </div>
    </section>
  );
}
