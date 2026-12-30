import { SESSION_STATUSES, statusText, type StatusDescription } from "@terminalx/portable/sessionStatus";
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

/**
 * What the chats behind a folded line want from the person, the most pressing first. Only those that want something:
 * one that works does not hide another's conflict, as it would in the one status of `combinedSessionStatus`.
 */
export function wantsAmong<T extends { id: string }>(sessions: readonly T[], statuses: Readonly<Record<string, StatusDescription | undefined>>): { session: T; pill: RowPill }[] {
  const order = (session: T) => SESSION_STATUSES.findIndex((status) => status.id === statuses[session.id]?.id);
  return sessions
    .flatMap((session) => {
      const status = statuses[session.id];
      const pill = status && rowStatusPill(status);
      return pill && pill.tone !== "working" ? [{ session, pill }] : [];
    })
    .sort((a, b) => order(a.session) - order(b.session));
}

/** The state in words, for a screen reader and the hover card: a question is not called an approval there either. */
export function rowStatusText(status: StatusDescription): string {
  const wants = WANTS[status.id];
  return wants && status.id !== "needs_permission" ? statusText({ label: wants.label, pr: status.pr }) : statusText(status);
}

/**
 * The word where a row's mark and time would be; it gives way to the row's actions as they do. A flex box: as text it
 * stood in a line box of its own, which made its row one pixel taller than the others.
 *
 * Where there is no room for a name beside it, only its dot is left: who wants something comes first. That is measured
 * in the nearest `@container/word`, which every row has around its name. `beside`: what stands there is the name and the
 * word alone, not a whole row, so less room is enough. `tip`: for a row without a hover card, which says the word too.
 */
export function RowStatusWord({ pill, beside = false, tip = false, ...rest }: { pill: RowPill; beside?: boolean; tip?: boolean } & { [data: `data-${string}`]: string }) {
  return (
    <span aria-hidden title={tip ? pill.label : undefined} data-testid="row-status-pill" data-status-tone={pill.tone} {...rest} className={cn("flex shrink-0 items-center whitespace-nowrap", yieldsToRowActions)}>
      <StateWord tone={PILL_TONE[pill.tone]} className={cn("[&>span:last-child]:hidden", beside ? "@[8.5rem]/word:[&>span:last-child]:block" : "@[11rem]/word:[&>span:last-child]:block")}>{pill.label}</StateWord>
    </span>
  );
}
