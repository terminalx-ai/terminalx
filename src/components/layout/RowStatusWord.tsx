import { statusText, type StatusDescription } from "@terminalx/portable/sessionStatus";
import { StateWord } from "@/components/ui/page";
import { cn } from "@/lib/cn";
import { yieldsToRowActions } from "./RowActions";

export interface RowPill {
  tone: "working" | "waiting" | "error";
  label: string;
}

/** What the row says, in the colours every state word has. */
const PILL_TONE = { working: "working", waiting: "attention", error: "failed" } as const;

/**
 * What a session wants, by its state and not by its icon: a request, a
 * question and a plan share one icon and one label in the shared table
 * (sessionStatusRules.json), which the phone and the server read too.
 */
const WANTS: Record<string, RowPill> = {
  needs_permission: { tone: "waiting", label: "Approval" },
  needs_answer: { tone: "waiting", label: "Question" },
  review_plan: { tone: "waiting", label: "Plan to read" },
  setup_failed: { tone: "waiting", label: "Setup failed" },
  merge_conflict: { tone: "waiting", label: "Merge conflict" },
  checks_failing: { tone: "error", label: "Checks failing" },
};

/**
 * The one word of a sidebar row, for local, cloud and machine sessions. A
 * state it does not know says "Needs you": never "Approval", which it may not
 * be. Idle and finished states, and rows already showing git diff stats
 * (`+N -M`), have none, so calm rows stay uncluttered.
 */
export function rowStatusPill(status: Pick<StatusDescription, "id" | "icon">, options?: { hasDiffStats?: boolean }): RowPill | null {
  if (options?.hasDiffStats) return null;
  if (WANTS[status.id]) return WANTS[status.id];
  switch (status.icon) {
    case "working":
      return { tone: "working", label: "Working" };
    case "approval":
    case "attention":
      return { tone: "waiting", label: "Needs you" };
    case "failing":
      return { tone: "error", label: "Checks failing" };
    default:
      return null;
  }
}

/** The state in words, for a screen reader and the hover card: a question is not called an approval there either. */
export function rowStatusText(status: StatusDescription): string {
  const wants = WANTS[status.id];
  return wants && status.id !== "needs_permission" ? statusText({ label: wants.label, pr: status.pr }) : statusText(status);
}

/** The word where a row's mark and time would be; it gives way to the row's actions as they do. */
export function RowStatusWord({ pill, ...rest }: { pill: RowPill } & Record<`data-${string}`, string>) {
  return (
    <span aria-hidden data-testid="row-status-pill" data-status-tone={pill.tone} {...rest} className={cn("shrink-0 whitespace-nowrap", yieldsToRowActions)}>
      <StateWord tone={PILL_TONE[pill.tone]}>{pill.label}</StateWord>
    </span>
  );
}
