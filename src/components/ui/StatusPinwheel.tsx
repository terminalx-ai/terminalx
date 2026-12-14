import { cn } from "@/lib/cn";
import { useExperimentalSettings } from "@/lib/experimentalSettings";
import { useReducedMotion } from "@/lib/reducedMotion";
import { MatrixWorkingIndicator } from "./MatrixWorkingIndicator";

/**
 * The one status glyph: four dots around a centre. Moving means busy; still means it is the reader's turn or it is
 * finished. The box is the same size in every state, so a change of state never moves what sits beside it.
 */
export type PinwheelState = "working" | "thinking" | "subagent" | "retrying" | "needs-you" | "done" | "stopped" | "failed";

export const PINWHEEL_LABEL: Record<PinwheelState, string> = {
  working: "Working",
  thinking: "Thinking",
  subagent: "Waiting on subagent",
  retrying: "Retrying",
  "needs-you": "Needs you",
  done: "Done",
  stopped: "Stopped",
  failed: "Failed",
};

const TONE: Record<PinwheelState, string> = {
  working: "text-info",
  thinking: "text-info",
  subagent: "text-muted-foreground",
  retrying: "text-warning",
  "needs-you": "text-warning",
  done: "text-add",
  stopped: "text-muted-foreground",
  failed: "text-destructive",
};

/** Each dot sits on its own arm: up, right, down, left. Motion lives in app.css (`.status-pinwheel`). */
const ARMS = [0, 90, 180, 270] as const;

export function StatusPinwheel({
  state,
  label,
  decorative = false,
  active = true,
  className,
  ...data
}: {
  state: PinwheelState;
  /** What a reader hears; the state's own name when absent. */
  label?: string;
  /** Inside something that already names the state, the glyph is hidden from assistive tech. */
  decorative?: boolean;
  /** Hold the still frame for a historical or paused activity. */
  active?: boolean;
  className?: string;
} & { [key: `data-${string}`]: string | undefined }) {
  const reduced = useReducedMotion();
  const name = label ?? PINWHEEL_LABEL[state];
  const a11y = decorative ? { "aria-hidden": true as const } : { role: "img" as const, "aria-label": name };
  return (
    <svg
      {...a11y}
      {...data}
      viewBox="0 0 16 16"
      focusable="false"
      data-status-pinwheel={state}
      data-motion={!active || reduced ? "still" : "live"}
      className={cn("status-pinwheel size-3.5 shrink-0 overflow-visible", TONE[state], className)}
    >
      <g className="status-pinwheel-rotor">
        {ARMS.map((angle) => (
          <g key={angle} transform={`rotate(${angle} 8 8)`}>
            <circle className="status-pinwheel-dot" cx="8" cy="8" r="1.9" fill="currentColor" />
          </g>
        ))}
      </g>
    </svg>
  );
}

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
  className,
  ...data
}: {
  label?: string;
  decorative?: boolean;
  active?: boolean;
  className?: string;
} & { [key: `data-${string}`]: string | undefined }) {
  const matrix = useExperimentalSettings()?.matrixWorkingIndicator === true;
  if (matrix) {
    return <MatrixWorkingIndicator label={label} decorative={decorative} active={active} className={className} {...data} />;
  }
  return <StatusPinwheel state="working" label={label} decorative={decorative} active={active} className={className} {...data} />;
}

/**
 * The pinwheel a session row's status shows, or null for a row that is calm (a PR, a branch, no changes). Busy rows
 * turn, rows waiting on the reader hold amber, and rows that broke show the cross.
 */
export function pinwheelForStatus(status: { id: string; icon: string }): PinwheelState | null {
  if (status.icon === "working") return "working";
  if (NEEDS_YOU_IDS.has(status.id)) return "needs-you";
  if (FAILED_IDS.has(status.id)) return "failed";
  if (status.icon === "approval" || status.icon === "attention") return "needs-you";
  if (status.icon === "failing") return "failed";
  return null;
}
