/**
 * Interactive `queue` / `steer` / `interrupt` track pill for mid-turn follow-ups (PRO-611).
 *
 * Wired to TerminalX's held-queue (`followUpRoute`) and structured-chat turn control.
 */
import type { KeyboardEvent } from "react";
import { ChevronDown, Clock, CornerDownRight, Zap } from "@/icons";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from "@/components/ui/menu";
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
    label: "Send after this turn",
    description: "Waits until the agent has finished",
  },
  {
    id: "steer",
    label: "Send at the next pause",
    description: "The agent reads it between two steps",
  },
  {
    id: "interrupt",
    label: "Send right away",
    description: "Stop the current turn and send this now",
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
 * Segmented `Queue | Steer | Send now` track pill shown while a turn is running.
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
            ? "bg-pill-waiting-bg text-pill-waiting-fg ring-1 ring-inset ring-pill-waiting-border shadow-xs"
            : option.id === "steer"
              ? "bg-(--surface-thumb) text-foreground shadow-button"
              : "bg-composer text-foreground ring-1 ring-inset ring-border-control shadow-xs";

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
              "inline-flex items-center gap-1 rounded-[6px] px-2.5 py-0.5 font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50",
              checked ? activeTone : "text-muted-foreground hover:bg-surface-hover hover:text-foreground",
              isDisabled && "cursor-not-allowed opacity-45 hover:bg-transparent hover:text-muted-foreground",
            )}
          >
            <Icon aria-hidden className="size-3 shrink-0" />
            <span>{option.label}</span>
            {option.id === "queue" && queuedCount > 0 && (
              <span
                data-testid="turn-track-queue-count"
                className="ml-0.5 inline-flex min-w-4 items-center justify-center rounded-[6px] bg-veil-strong px-1 font-mono text-xs leading-tight text-foreground tabular-nums"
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
            "h-8 shrink-0 gap-1.5 border px-2",
            effectiveValue === "interrupt"
              ? "border-pill-waiting-border bg-pill-waiting-bg text-pill-waiting-fg"
              : effectiveValue === "steer"
                ? "border-transparent text-muted-foreground"
                : "border-transparent text-muted-foreground",
          )}
        >
          <Icon aria-hidden className="size-3.5 shrink-0" />
          <span>{current.label}</span>
          {effectiveValue === "queue" && queuedCount > 0 && (
            <span className="inline-flex min-w-4 items-center justify-center rounded-[9px] bg-veil-strong px-1 font-mono text-2xs leading-tight text-foreground tabular-nums">{queuedCount}</span>
          )}
          <ChevronDown aria-hidden className="size-3 text-faint" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-[min(16rem,calc(100vw-2rem))]">
        <DropdownMenuLabel>When the agent gets your message</DropdownMenuLabel>
        <DropdownMenuRadioGroup value={effectiveValue} onValueChange={(next) => onChange(next as TurnTrackMode)}>
          {TURN_TRACK_OPTIONS.map((option) => {
            const blocked = option.id === "steer" && !canSteer;
            return (
              <DropdownMenuRadioItem key={option.id} value={option.id} disabled={blocked} className="flex-col items-start gap-0" data-testid={`turn-track-chip-${option.id}`}>
                <span>{option.label}</span>
                <span className="text-2xs text-muted-foreground">{blocked ? steerDisabledReason : option.description}</span>
              </DropdownMenuRadioItem>
            );
          })}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * Beside the send button while the chat waits for its plan's limit: when a message sent now goes out, and the way past
 * the wait, for example after a change of model.
 */
export function SendsAtChip({ at, disabled = false, onSend, onSendNow }: { at: string; /** Nothing to send, or it cannot go. */ disabled?: boolean; onSend: () => void; onSendNow: () => void }) {
  const menu = useRowMenu();
  return (
    <DropdownMenu {...menu.root}>
      <DropdownMenuTrigger asChild {...menu.trigger}>
        <Button type="button" variant="ghost" size="sm" data-testid="sends-at-chip" title="The usage limit is reached. Your message goes out when it resets." className="h-8 shrink-0 gap-1.5 px-2 text-muted-foreground">
          <Clock aria-hidden className="size-3.5 shrink-0" />
          <span className="tabular-nums whitespace-nowrap @max-[420px]:sr-only">Send at {at}</span>
          <ChevronDown aria-hidden className="size-3 text-faint" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-[min(16rem,calc(100vw-2rem))]">
        <DropdownMenuItem disabled={disabled} onSelect={onSend} className="flex-col items-start gap-0">
          <span>Send at {at}</span>
          <span className="text-xs text-muted-foreground">When the usage limit resets</span>
        </DropdownMenuItem>
        <DropdownMenuItem disabled={disabled} onSelect={onSendNow} className="flex-col items-start gap-0">
          <span>Send now</span>
          <span className="text-xs text-muted-foreground">For example after you changed the model</span>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
