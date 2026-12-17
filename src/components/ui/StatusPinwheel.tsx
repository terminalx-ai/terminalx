import { forwardRef, type CSSProperties, type Ref } from "react";
import type { IconProps } from "@/icons";
import { cn } from "@/lib/cn";
import { useExperimentalSettings } from "@/lib/experimentalSettings";
import { useReducedMotion } from "@/lib/reducedMotion";
import { MatrixWorkingIndicator } from "./MatrixWorkingIndicator";

/**
 * The one status mark: four dots in a "+". Every state keeps the same shape; the dots light up one after another
 * (clockwise) while something is going on, and hold still when it is the reader's turn or it is finished. Pace tells
 * the state, colour tells the meaning, and the box is the same size in every state, so nothing beside it moves.
 */
export type PinwheelState =
  | "working"
  | "thinking"
  | "subagent"
  | "processing"
  | "loading"
  | "retrying"
  | "needs-you"
  | "queued"
  | "done"
  | "stopped"
  | "failed"
  | "offline";

export const PINWHEEL_LABEL: Record<PinwheelState, string> = {
  working: "Working",
  thinking: "Thinking",
  subagent: "Waiting on subagent",
  processing: "Processing",
  loading: "Loading",
  retrying: "Retrying",
  "needs-you": "Needs you",
  queued: "Queued",
  done: "Done",
  stopped: "Stopped",
  failed: "Failed",
  offline: "Offline",
};

/** Blue: an agent is at work. Grey: the app is loading, or a quiet state. Orange: needs you. Green: done. Red: failed. */
const TONE: Record<PinwheelState, string> = {
  working: "text-info",
  thinking: "text-info",
  subagent: "text-info",
  processing: "text-info",
  loading: "text-muted-foreground",
  retrying: "text-warning",
  "needs-you": "text-warning",
  queued: "text-muted-foreground",
  done: "text-add",
  stopped: "text-muted-foreground",
  failed: "text-destructive",
  offline: "text-faint",
};

/** Each dot sits on its own arm: up, right, down, left. `--pinwheel-arm` orders the wave in app.css. */
const ARMS = [0, 90, 180, 270] as const;

export function StatusPinwheel({
  state,
  label,
  decorative = false,
  iconBox = false,
  svgSize,
  active = true,
  className,
  ref,
  ...data
}: {
  state: PinwheelState;
  /** What a reader hears; the state's own name when absent. */
  label?: string;
  /** Inside something that already names the state, the mark is hidden from assistive tech. */
  decorative?: boolean;
  /** Sized like a drawn icon (16 by attribute, no size class), so the place's own `[&_svg]:size-*` rule sets the box. */
  iconBox?: boolean;
  /** Explicit numeric SVG user-space size (`width`/`height` attrs) when nested inside an outer `<svg>`. */
  svgSize?: number;
  /** Hold the still frame for a historical or paused activity. */
  active?: boolean;
  className?: string;
  ref?: Ref<SVGSVGElement>;
} & { [key: `data-${string}`]: string | undefined }) {
  const reduced = useReducedMotion();
  // Read as the app last loaded it: a status mark never starts that read itself.
  const matrix = useExperimentalSettings(false)?.matrixWorkingIndicator === true;
  const name = label ?? PINWHEEL_LABEL[state];
  // The experimental matrix grid stands for "working" everywhere it is shown; every other state keeps the four dots.
  if (matrix && state === "working") {
    return <MatrixWorkingIndicator label={name} decorative={decorative} active={active} svgSize={svgSize} className={className} {...data} />;
  }
  const a11y = decorative ? { "aria-hidden": true as const } : { role: "img" as const, "aria-label": name };
  const resolvedSize = svgSize ?? (iconBox ? 16 : undefined);
  return (
    <svg
      ref={ref}
      {...a11y}
      {...data}
      viewBox="0 0 16 16"
      {...(resolvedSize != null ? { width: resolvedSize, height: resolvedSize } : {})}
      focusable="false"
      data-status-pinwheel={state}
      data-motion={!active || reduced ? "still" : "live"}
      className={cn("status-pinwheel shrink-0 overflow-visible", resolvedSize == null && "size-3.5", TONE[state], className)}
    >
      {ARMS.map((angle, arm) => (
        <g key={angle} transform={`rotate(${angle} 8 8)`} style={{ "--pinwheel-arm": arm } as CSSProperties}>
          <circle className="status-pinwheel-dot" cx="8" cy="8" r="1.9" fill="currentColor" />
        </g>
      ))}
    </svg>
  );
}

/**
 * Size by place: 12 buttons and chips, 14 rows, tabs and labels, 20 a loading panel, 28 a whole page. `icon` keeps the
 * box of the drawn icon it replaces inside a button or menu that sizes its icons itself.
 */
export type MarkSize = 12 | 14 | 20 | 28 | "icon";
const MARK_SIZE: Record<Exclude<MarkSize, "icon">, string> = { 12: "size-3", 14: "size-3.5", 20: "size-5", 28: "size-7" };

/** `current` takes the colour of the text around it, for a mark inside a button or a coloured line. */
export type MarkTone = "muted" | "info" | "warning" | "add" | "destructive" | "faint" | "current";
const MARK_TONE: Record<MarkTone, string> = {
  muted: "text-muted-foreground",
  info: "text-info",
  warning: "text-warning",
  add: "text-add",
  destructive: "text-destructive",
  faint: "text-faint",
  current: "text-current",
};

/**
 * The status mark for generic loading or processing: a button at work, a panel loading, a slow step running. A size
 * class in `className` (the box of the icon it replaces) wins over `size`, so swapping it in never moves the layout.
 */
export function ProcessingMark({
  size = 14,
  tone = "muted",
  state = "loading",
  label,
  decorative = false,
  className,
  ...data
}: {
  size?: MarkSize;
  tone?: MarkTone;
  state?: Extract<PinwheelState, "loading" | "processing" | "working" | "retrying" | "offline">;
  label?: string;
  decorative?: boolean;
  className?: string;
} & { [key: `data-${string}`]: string | undefined }) {
  return (
    <StatusPinwheel
      {...data}
      state={state}
      label={label}
      decorative={decorative}
      iconBox={size === "icon"}
      className={cn(size !== "icon" && MARK_SIZE[size], MARK_TONE[tone], className)}
    />
  );
}

/** The mark shaped as an icon component, for tables that map a state to an icon. Always hidden: the row names it. */
function markIcon(state: PinwheelState, displayName: string) {
  const MarkIcon = forwardRef<SVGSVGElement, IconProps>(function MarkIcon({ className }, ref) {
    return <StatusPinwheel ref={ref} state={state} decorative iconBox className={className} />;
  });
  MarkIcon.displayName = displayName;
  return MarkIcon;
}

/** An agent or a run at work, in blue unless the table colours it. */
export const WorkingIcon = markIcon("working", "WorkingIcon");
/** The app loading or saving something, in grey unless the table colours it. */
export const LoadingIcon = markIcon("loading", "LoadingIcon");

// A tab waiting on the reader with nothing more specific ("needs_attention") is a "Needs you" row, not a failure.
const NEEDS_YOU_IDS = new Set(["needs_permission", "needs_answer", "review_plan", "needs_attention"]);
const FAILED_IDS = new Set(["setup_failed"]);

/**
 * The canonical processing / working indicator across sessions, bots, duties,
 * hand-offs, orchestration, and running steps: shows the experimental 3x3
 * matrix grid when enabled, otherwise the four-dot StatusPinwheel.
 */
export function WorkingIndicator({
  label = "Working",
  decorative = false,
  active = true,
  state = "working",
  className,
  ...data
}: {
  label?: string;
  decorative?: boolean;
  active?: boolean;
  /** The pinwheel's state: `queued` for a step set back once its turn is history. The matrix grid has one look. */
  state?: Extract<PinwheelState, "working" | "queued">;
  className?: string;
} & { [key: `data-${string}`]: string | undefined }) {
  const matrix = useExperimentalSettings()?.matrixWorkingIndicator === true;
  if (matrix) {
    return <MatrixWorkingIndicator label={label} decorative={decorative} active={active} className={className} {...data} />;
  }
  return <StatusPinwheel state={state} label={label} decorative={decorative} active={active} className={className} {...data} />;
}

/**
 * The mark a session row's status shows, or null for a row that is calm (a PR, a branch, no changes). Busy rows wave,
 * rows waiting on the reader hold orange, and rows that broke hold red.
 */
export function pinwheelForStatus(status: { id: string; icon: string }): PinwheelState | null {
  if (status.icon === "working") return "working";
  if (NEEDS_YOU_IDS.has(status.id)) return "needs-you";
  if (FAILED_IDS.has(status.id)) return "failed";
  if (status.icon === "approval" || status.icon === "attention") return "needs-you";
  if (status.icon === "failing") return "failed";
  return null;
}
