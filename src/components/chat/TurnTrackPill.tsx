/**
 * Interactive `queue` / `steer` / `interrupt` track pill for mid-turn follow-ups (PRO-611).
 *
 * Turn-dispatch routing semantics adapted from t3code's `composerDispatch.ts` (MIT License)
 * and wired to TerminalX's held-queue (`followUpRoute`) and structured-chat turn control.
 */
import type { KeyboardEvent } from "react";
import { ChevronDown, Clock, CornerDownRight, Zap } from "@/icons";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from "@/components/ui/menu";
import { useRowMenu } from "@/components/ui/useRowMenu";
import { cn } from "@/lib/cn";
import { followUpRoute } from "@/lib/heldQueue";

export type TurnTrackMode = "queue" | "steer" | "interrupt";

export interface TurnTrackOption {
  id: TurnTrackMode;
  label: string;
  description: string;
}

export const TURN_TRACK_OPTIONS: readonly TurnTrackOption[] = [
  {
    id: "queue",
    label: "Queue",
    description: "Hold this follow-up until the current turn finishes",
  },
  {
    id: "steer",
    label: "Steer",
    description: "Inject guidance into the running turn without stopping it",
  },
  {
    id: "interrupt",
    label: "Interrupt",
    description: "Interrupt the active turn and send immediately",
  },
] as const;

/** Default track mode derived from TerminalX's existing `followUps` setting. */
export function defaultTurnTrackForFollowUps(followUps?: "now" | "hold"): TurnTrackMode {
  return followUps === "now" ? "steer" : "queue";
}

/**
 * Resolve the effective dispatch action for a composer submit.
 * - When idle (`!busy`), always returns `"send"`.
 * - When steering is unavailable (`canSteer === false`), a `"steer"` selection safely falls back to `"queue"`.
 * - When `alternateModifier` is held, flips between queued vs. immediate/interrupt delivery using `followUpRoute`.
 */
export function resolveTurnTrackAction(input: {
  busy: boolean;
  track: TurnTrackMode;
  alternateModifier?: boolean;
  canSteer?: boolean;
  followUps?: "now" | "hold";
}): "send" | TurnTrackMode {
  if (!input.busy) return "send";
  const canSteer = input.canSteer !== false;

  if (input.alternateModifier) {
    if (input.followUps) {
      const routed = followUpRoute(input.followUps, true);
      if (routed === "hold") return "queue";
      if (routed === "interrupt") return "interrupt";
      return canSteer ? "steer" : "queue";
    }
    if (input.track === "queue") return canSteer ? "steer" : "interrupt";
    return "queue";
  }

  if (input.track === "steer" && !canSteer) return "queue";
  return input.track;
}

/**
 * Translate a resolved `TurnTrackMode` into the boolean `alternate` flag expected by
 * TerminalX's existing `onSend(text, images, alternate, files)` callback.
 */
export function turnTrackUsesAlternate(track: TurnTrackMode, followUps?: "now" | "hold"): boolean {
  if (followUps === "hold") return track !== "queue";
  if (followUps === "now") return track === "queue";
  return track === "interrupt";
}

export interface TurnTrackPillProps {
  value: TurnTrackMode;
  onChange: (mode: TurnTrackMode) => void;
  /** False when the active turn cannot accept mid-turn steering (e.g. during compaction). */
  canSteer?: boolean;
  /** Tooltip explaining why Steer is disabled when `canSteer` is false. */
  steerDisabledReason?: string;
  disabled?: boolean;
  /** Optional badge count of currently held/queued follow-ups. */
  queuedCount?: number;
  className?: string;
}

/**
 * Segmented `Queue | Steer | Interrupt` track pill shown while a turn is running.
 * Keyboard accessible via Left/Right arrow keys and radio semantics.
 */
export function TurnTrackPill({
  value,
  onChange,
  canSteer = true,
  steerDisabledReason = "Steering is unavailable while this turn is running",
  disabled = false,
  queuedCount = 0,
  className,
}: TurnTrackPillProps) {
  const effectiveValue: TurnTrackMode = value === "steer" && !canSteer ? "queue" : value;

  const enabledModes: TurnTrackMode[] = TURN_TRACK_OPTIONS.filter(
    (opt) => !(opt.id === "steer" && !canSteer),
  ).map((opt) => opt.id);

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>, currentId: TurnTrackMode) => {
    if (disabled) return;
    if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
    event.preventDefault();
    const index = enabledModes.indexOf(currentId);
    if (index === -1 || enabledModes.length === 0) return;
    const delta = event.key === "ArrowRight" ? 1 : -1;
    const next = enabledModes[(index + delta + enabledModes.length) % enabledModes.length];
    onChange(next);
  };

  return (
    <div
      role="radiogroup"
      aria-label="Mid-turn follow-up mode"
      data-testid="turn-track-pill"
      data-track={effectiveValue}
      className={cn(
        "inline-flex items-center rounded-full border-[0.5px] border-border-subtle bg-surface-subtle p-0.5 text-xs",
        disabled && "pointer-events-none opacity-55",
        className,
      )}
    >
      {TURN_TRACK_OPTIONS.map((option) => {
        const isSteerBlocked = option.id === "steer" && !canSteer;
        const isDisabled = disabled || isSteerBlocked;
        const checked = effectiveValue === option.id;
        const Icon = option.id === "queue" ? Clock : option.id === "steer" ? CornerDownRight : Zap;
        const activeTone =
          option.id === "interrupt"
            ? "bg-pill-waiting-bg text-pill-waiting-fg ring-1 ring-pill-waiting-border shadow-xs"
            : option.id === "steer"
              ? "bg-accent/15 text-accent ring-1 ring-accent/30 shadow-xs"
              : "bg-composer text-foreground ring-1 ring-border-control shadow-xs";

        return (
          <button
            key={option.id}
            type="button"
            role="radio"
            aria-checked={checked}
            disabled={isDisabled}
            tabIndex={checked ? 0 : -1}
            title={isSteerBlocked ? steerDisabledReason : option.description}
            data-testid={`turn-track-${option.id}`}
            onClick={() => {
              if (!isDisabled) onChange(option.id);
            }}
            onKeyDown={(event) => handleKeyDown(event, option.id)}
            className={cn(
              "inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 font-medium transition-colors outline-none focus-visible:ring-1 focus-visible:ring-ring",
              checked ? activeTone : "text-muted-foreground hover:bg-surface-hover hover:text-foreground",
              isDisabled && "cursor-not-allowed opacity-45 hover:bg-transparent hover:text-muted-foreground",
            )}
          >
            <Icon aria-hidden className="size-3 shrink-0" />
            <span>{option.label}</span>
            {option.id === "queue" && queuedCount > 0 && (
              <span
                data-testid="turn-track-queue-count"
                className="ml-0.5 inline-flex min-w-4 items-center justify-center rounded-full bg-veil-strong px-1 font-mono text-xs leading-tight text-foreground tabular-nums"
              >
                {queuedCount}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}

/**
 * The follow-up mode, visible in the composer row while a turn runs (`Queue ⌄`): what a message sent now will do is
 * on screen, not only inside the `+` menu, and a click opens the same three choices.
 */
export function TurnTrackChip({
  value,
  onChange,
  canSteer = true,
  steerDisabledReason = "Steering is unavailable while this turn is running",
  disabled = false,
  queuedCount = 0,
}: TurnTrackPillProps) {
  const menu = useRowMenu();
  const effectiveValue: TurnTrackMode = value === "steer" && !canSteer ? "queue" : value;
  const current = TURN_TRACK_OPTIONS.find((option) => option.id === effectiveValue)!;
  const Icon = effectiveValue === "queue" ? Clock : effectiveValue === "steer" ? CornerDownRight : Zap;
  return (
    <DropdownMenu {...menu.root}>
      <DropdownMenuTrigger asChild {...menu.trigger} disabled={disabled}>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          title={`Follow-up mode: ${current.label}. ${current.description}`}
          aria-label={`Follow-up mode: ${current.label}`}
          data-testid="turn-track-chip"
          data-track={effectiveValue}
          className={cn(
            "h-7 shrink-0 gap-1 rounded-full border px-2 text-xs",
            effectiveValue === "interrupt"
              ? "border-pill-waiting-border bg-pill-waiting-bg text-pill-waiting-fg"
              : effectiveValue === "steer"
                ? "border-accent/30 bg-accent/12 text-accent"
                : "border-transparent text-muted-foreground hover:bg-veil-raised hover:text-foreground",
          )}
        >
          <Icon aria-hidden className="size-3.5 shrink-0" />
          <span>{current.label}</span>
          {effectiveValue === "queue" && queuedCount > 0 && (
            <span className="inline-flex min-w-4 items-center justify-center rounded-full bg-veil-strong px-1 font-mono text-2xs leading-tight text-foreground tabular-nums">{queuedCount}</span>
          )}
          <ChevronDown aria-hidden className="size-3 text-faint" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-[16rem]">
        <DropdownMenuLabel>Follow-up mode</DropdownMenuLabel>
        <DropdownMenuRadioGroup value={effectiveValue} onValueChange={(next) => onChange(next as TurnTrackMode)}>
          {TURN_TRACK_OPTIONS.map((option) => {
            const blocked = option.id === "steer" && !canSteer;
            return (
              <DropdownMenuRadioItem key={option.id} value={option.id} disabled={blocked} className="flex-col items-start gap-0" data-testid={`turn-track-chip-${option.id}`}>
                <span>{option.label}</span>
                <span className="text-2xs text-faint">{blocked ? steerDisabledReason : option.description}</span>
              </DropdownMenuRadioItem>
            );
          })}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
