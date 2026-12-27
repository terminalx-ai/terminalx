import { CircleAlert, CircleCheck, CircleDashed, CircleX, Hourglass, ScanSearch, SkipForward, Sparkles, Square } from "@/icons";
import { WorkingIcon, StatusPinwheel, WorkingIndicator, type PinwheelState } from "@/components/ui/StatusPinwheel";
import { StateWord, type Tone } from "@/components/ui/page";
import { cn } from "@/lib/cn";
import { PIECE_STATE_LABEL, type ShownPieceState } from "@/lib/orchestration";
import type { PieceState } from "@/types/orchestration";

/** One glyph and colour per piece state: the Run view's labels and the sidebar's worker rows (PRO-281) draw the same. */
export const PIECE_STATE_STYLE: Record<ShownPieceState, { icon: typeof CircleCheck; className: string }> = {
  queued: { icon: CircleDashed, className: "text-faint" },
  // Queued behind a piece that cannot go on by itself (18.03): the dashed circle, named for what holds it.
  waiting: { icon: CircleDashed, className: "text-muted-foreground" },
  running: { icon: WorkingIcon, className: "text-accent" },
  stalled: { icon: Hourglass, className: "text-warning" },
  verifying: { icon: ScanSearch, className: "text-info" },
  done: { icon: CircleCheck, className: "text-add" },
  // Red, as 18.03 draws it: a blocked piece is what holds the run up.
  blocked: { icon: CircleAlert, className: "text-destructive" },
  failed: { icon: CircleX, className: "text-destructive" },
  stopped: { icon: Square, className: "text-faint" },
  skipped: { icon: SkipForward, className: "text-faint" },
  lead: { icon: Sparkles, className: "text-accent" },
};

/**
 * The states the shared status pinwheel draws: busy pieces turn, finished ones stand still. A blocked piece the run
 * hands to the lead by itself waits on another agent; one the person must decide on keeps its red alert (18.03).
 */
function pieceGlyph(state: ShownPieceState, toLead: boolean): { pinwheel: PinwheelState; className: string } | null {
  switch (state) {
    case "running":
    case "verifying":
      return { pinwheel: "working", className: PIECE_STATE_STYLE[state].className };
    case "done":
      return { pinwheel: "done", className: PIECE_STATE_STYLE.done.className };
    case "failed":
      return { pinwheel: "failed", className: PIECE_STATE_STYLE.failed.className };
    case "stopped":
      return { pinwheel: "stopped", className: PIECE_STATE_STYLE.stopped.className };
    case "blocked":
      return toLead ? { pinwheel: "subagent", className: "text-muted-foreground" } : null;
    default:
      return null;
  }
}

function Glyph({ state, toLead }: { state: ShownPieceState; toLead: boolean }) {
  const glyph = pieceGlyph(state, toLead);
  if (glyph?.pinwheel === "working") return <WorkingIndicator decorative className="text-current" />;
  if (glyph) return <StatusPinwheel state={glyph.pinwheel} decorative />;
  const { icon: Icon } = PIECE_STATE_STYLE[state];
  return <Icon aria-hidden className="size-3.5 shrink-0" />;
}

function toneOf(state: ShownPieceState, toLead: boolean): string {
  return pieceGlyph(state, toLead)?.className ?? PIECE_STATE_STYLE[state].className;
}

const TONE: Record<ShownPieceState, Tone> = {
  queued: "neutral", waiting: "neutral", running: "working", verifying: "working", lead: "working", stalled: "attention",
  done: "done", blocked: "failed", failed: "failed", stopped: "neutral", skipped: "neutral",
};

/** A piece's state in a word, as every row, card and panel of the Run view says it. */
export function PieceStateWord({ state, toLead = false }: { state: ShownPieceState; /** Stuck, and the run gives it to the main agent by itself: nothing waits on the person. */ toLead?: boolean }) {
  if (state === "blocked" && toLead) return <StateWord tone="neutral">Going to the main agent</StateWord>;
  return <StateWord tone={TONE[state]} live={TONE[state] === "working"}>{PIECE_STATE_LABEL[state]}</StateWord>;
}

/** The mark alone, as a worker row leads with it; the state is its name. */
export function PieceStateIcon({ state, toLead = false, className }: { state: PieceState; toLead?: boolean; className?: string }) {
  return (
    <span role="img" aria-label={PIECE_STATE_LABEL[state]} title={PIECE_STATE_LABEL[state]} data-piece-mark={state} className={cn("inline-flex shrink-0", toneOf(state, toLead), className)}>
      <Glyph state={state} toLead={toLead} />
    </span>
  );
}
