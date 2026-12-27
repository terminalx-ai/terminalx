/**
 * Accessible Full-Duplex Voice Mode Control Bar (PRO-617).
 *
 * Displays:
 * - Live voice state badge (`Idle` / `Listening` / `Processing` / `Speaking` / `Interrupted`)
 * - Mic / Mute toggle and Hands-Free vs Push-to-Talk control
 * - Barge-in Interrupt button to immediately cancel active TTS playback
 * - Local ONNX vs OS speech engine badge with model readiness tooltip and setup/refresh controls
 */
import {
  AudioLines,
  Cpu,
  Download,
  Hand,
  Mic,
  MicOff,
  Radio,
  RefreshCw,
  Square,
  Volume2,
  X,
} from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { Chip } from "@/components/ui/chip";
import { cn } from "@/lib/cn";
import type {
  VoiceEngineKind,
  VoiceInputMode,
  VoiceModePhase,
  VoiceModeState,
} from "@/lib/voiceMode";
import { WithTooltip } from "@/components/ui/tooltip";

export interface VoiceModeBarProps {
  state: VoiceModeState;
  setupBusy?: boolean;
  setupNote?: string | null;
  onToggleActive: () => void;
  onToggleMute: () => void;
  onInterrupt: () => void;
  onChangeInputMode?: (mode: VoiceInputMode) => void;
  onPushToTalkDown?: () => void;
  onPushToTalkUp?: () => void;
  onRefreshModels?: () => void;
  onSetupModels?: () => void;
  /** Optional dismiss handler when mounted as a collapsible drawer above the composer. */
  onClose?: () => void;
  className?: string;
}

const PHASE_META: Record<
  VoiceModePhase,
  { label: string; announcement: string; badgeClass: string; spin?: boolean }
> = {
  idle: {
    label: "Idle",
    announcement: "Voice mode idle",
    badgeClass: "border-pill-neutral-border bg-pill-neutral-bg text-pill-neutral-fg",
  },
  listening: {
    label: "Listening",
    announcement: "Voice mode listening for speech",
    badgeClass: "border-accent/30 bg-accent/12 text-accent",
  },
  processing: {
    label: "Processing",
    announcement: "Processing spoken request",
    badgeClass: "border-pill-waiting-border bg-pill-waiting-bg text-pill-waiting-fg",
    spin: true,
  },
  speaking: {
    label: "Speaking",
    announcement: "Agent speaking — interrupt anytime",
    badgeClass: "border-pill-success-border bg-pill-success-bg text-pill-success-fg",
  },
  interrupted: {
    label: "Interrupted",
    announcement: "Agent speech interrupted by barge-in",
    badgeClass: "border-pill-error-border bg-pill-error-bg text-pill-error-fg",
  },
};

function renderPhaseIcon(phase: VoiceModePhase) {
  switch (phase) {
    case "listening":
      return <AudioLines className="size-3.5" aria-hidden="true" />;
    case "processing":
      return <ProcessingMark tone="current" decorative className="size-3.5" />;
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
      label: "On this computer",
      title: models
        ? `Speech is understood on this computer (${models})`
        : "Speech is understood on this computer",
      className: "border-accent/30 bg-accent/12 text-accent",
    };
  }
  const missingDetails = !state.modelReadiness.localOnnxReady
    ? state.modelReadiness.vadReady &&
      state.modelReadiness.sttReady &&
      state.modelReadiness.runnerAvailable === false
      ? "System speech: the models are here, but the program that runs them is missing"
      : state.modelReadiness.modelsRoot
        ? `System speech: no speech models in ${state.modelReadiness.modelsRoot}`
        : "System speech: no speech models on this computer"
    : "Operating system speech recognition engine";
  return {
    label: "System speech",
    title: missingDetails,
    className: "border-border-subtle bg-surface-subtle text-muted-foreground",
  };
}

export function VoiceModeBar({
  state,
  setupBusy = false,
  setupNote = null,
  onToggleActive,
  onToggleMute,
  onInterrupt,
  onChangeInputMode,
  onPushToTalkDown,
  onPushToTalkUp,
  onRefreshModels,
  onSetupModels,
  onClose,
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
        : setupNote);

  return (
    <section
      role="region"
      aria-label="Voice mode"
      data-testid="voice-mode-bar"
      data-voice-phase={state.phase}
      className={cn(
        "flex flex-wrap items-center justify-between gap-x-3 gap-y-2 rounded-panel border border-border-control bg-composer px-3 py-2 text-xs text-foreground shadow-elevated animate-fade-in",
        className,
      )}
    >
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
        <Button
          variant="outline"
          size="sm"
          onClick={onToggleActive}
          aria-pressed={state.enabled}
          aria-label={state.enabled ? "Stop voice mode" : "Start voice mode"}
          className={cn(
            "shrink-0 rounded-control transition-colors",
            state.enabled
              ? "border-pill-error-border bg-pill-error-bg text-pill-error-fg hover:bg-destructive/15 hover:text-destructive"
              : "border-border-control bg-surface-subtle text-foreground hover:bg-surface-hover",
          )}
        >
          <Radio className="size-3.5" aria-hidden="true" />
          <span>{state.enabled ? "End voice" : "Voice mode"}</span>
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

        {!state.modelReadiness.localOnnxReady && onSetupModels && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={setupBusy}
            onClick={onSetupModels}
            aria-label="Set up speech on this computer"
            title="Understand your speech on this computer instead of with the system’s speech"
            data-testid="voice-setup-models"
            className="h-6 shrink-0 gap-1 rounded-control px-2 text-xs text-muted-foreground hover:bg-surface-hover hover:text-foreground"
          >
            <Download className="size-3" aria-hidden="true" />
            <span>{setupBusy ? "Checking…" : "Set up on this computer"}</span>
          </Button>
        )}

        {state.modelReadiness.localOnnxReady && onRefreshModels && (
          <WithTooltip label="Check the speech models again">
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              disabled={setupBusy}
              onClick={onRefreshModels}
              aria-label="Check the speech models again"
              data-testid="voice-refresh-models"
              className="shrink-0 text-muted-foreground hover:bg-surface-hover hover:text-foreground"
            >
              {setupBusy ? <ProcessingMark size={12} tone="current" decorative /> : <RefreshCw className="size-3" aria-hidden="true" />}
            </Button>
          </WithTooltip>
        )}

        {state.enabled && !state.isMuted && (
          <div
            role="meter"
            aria-label="Microphone input level"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={levelPercent}
            title={isPtt ? "Hold to talk · release to send" : "Speak naturally · interrupt anytime"}
            className="hidden h-1.5 w-20 shrink-0 overflow-hidden rounded-[8px] bg-well ring-1 ring-border-subtle sm:block"
          >
            <div
              className="h-full rounded-[8px] bg-accent transition-[width] duration-75"
              style={{ width: `${levelPercent}%` }}
            />
          </div>
        )}

        {subtitle && (
          <p
            data-testid="voice-live-subtitle"
            className={cn(
              "min-w-0 flex-1 truncate text-xs",
              state.error ? "text-destructive" : "text-muted-foreground",
            )}
          >
            {subtitle}
          </p>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        {onChangeInputMode && (
          <Button
            variant="outline"
            size="sm"
            onClick={() =>
              onChangeInputMode(isPtt ? "hands-free" : "push-to-talk")
            }
            aria-pressed={isPtt}
            aria-label={
              isPtt
                ? "Switch to hands-free voice detection"
                : "Switch to push-to-talk mode"
            }
            className={cn(
              "rounded-control border-border-control bg-surface-subtle text-foreground hover:bg-surface-hover",
              isPtt && "border-accent/35 bg-accent/10 text-accent hover:bg-accent/15",
            )}
          >
            {isPtt ? "Push-to-talk" : "Hands-Free"}
          </Button>
        )}

        {state.enabled && isPtt && (
          <Button
            variant={state.isPushToTalkPressed ? "accent" : "outline"}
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
                if (!event.repeat) {
                  onPushToTalkDown?.();
                }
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
            className={cn(
              "rounded-control",
              !state.isPushToTalkPressed && "border-border-control bg-surface-subtle hover:bg-surface-hover",
            )}
          >
            <Mic className="size-3.5" aria-hidden="true" />
            <span>{state.isPushToTalkPressed ? "Talking..." : "Hold to talk"}</span>
          </Button>
        )}

        <Button
          variant={state.isMuted ? "destructive" : "outline"}
          size="sm"
          onClick={onToggleMute}
          disabled={!state.enabled}
          aria-pressed={state.isMuted}
          aria-label={state.isMuted ? "Unmute microphone" : "Mute microphone"}
          className={cn(
            "rounded-control",
            !state.isMuted && "border-border-control bg-surface-subtle text-foreground hover:bg-surface-hover",
          )}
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
          className={cn(
            "rounded-control",
            !canInterrupt && "border-border-control bg-surface-subtle text-muted-foreground",
          )}
        >
          <Square className="size-3.5" aria-hidden="true" />
          <span>Interrupt</span>
        </Button>

        {onClose && (
          <WithTooltip label="Hide voice mode bar">
            <Button
              variant="ghost"
              size="icon-xs"
              onClick={onClose}
              aria-label="Hide voice mode bar"
              data-testid="voice-mode-close"
            >
              <X className="size-3" aria-hidden="true" />
            </Button>
          </WithTooltip>
        )}
      </div>
    </section>
  );
}
