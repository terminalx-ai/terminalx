import { useCallback, useRef, useState } from "react";
import type { StatusDescription } from "@terminalx/portable/sessionStatus";
import type { SessionSummary } from "@/lib/api";
import { cn } from "@/lib/cn";
import { useRowSummary } from "@/lib/summaries";
import type { SessionEntry } from "@/types/session";

/** What the second line of a sidebar row says. `branch` and `pr` stand together, "sort-orders · PR #48 checks failing". */
export type SecondLineText =
  | { kind: "said"; text: string }
  | { kind: "place"; branch: string | null; pr: string | null; failing: boolean }
  /** The words are being read: the line is there already, so the row does not grow when they come. */
  | { kind: "reading" };

/** The person is wanted for something that was said: a request, a question, a plan. A failed setup or a conflict is no conversation. */
const ASKS: Record<string, string> = {
  needs_permission: "Asks for your permission",
  needs_answer: "Has a question for you",
  review_plan: "Has a plan for you to review",
  needs_attention: "Waiting for you",
};

export const asksSomething = (status: Pick<StatusDescription, "id">) => status.id in ASKS;

const PR_STATE: Record<string, string> = {
  merge_conflict: "has conflicts",
  checks_failing: "checks failing",
  in_merge_queue: "in the merge queue",
  draft: "draft",
  checks_running: "checks running",
  ready_to_merge: "ready to merge",
  open_pr: "in review",
  merged: "merged",
};

/** The pull request in words. `said`: the row's own word tells the state already, so only its number is given. */
export function prWords(number: number | null, status: Pick<StatusDescription, "id">, state: "merged" | "draft" | "failing" | "open" | null, said: boolean): string | null {
  if (number === null) return null;
  // While the agent works, the row's status is about the agent; what is known of the pull request still counts.
  const words = PR_STATE[status.id] ?? (state === "failing" ? "checks failing" : state === "open" ? null : state);
  return said || !words ? `PR #${number}` : `PR #${number} ${words}`;
}

/** Text of a chat stands on one line: its line breaks and runs of space become one space. */
const oneLine = (text: string | null | undefined) => text?.replace(/\s+/g, " ").trim() || null;

/**
 * The second line of a row, or null for a row that stays one line. While the
 * chat wants the person or has something unread: what it asks, else what it
 * said last. Otherwise its branch and pull request.
 */
export function secondLine({ status, unread, summary, branch, pr, failing }: {
  status: Pick<StatusDescription, "id" | "icon">;
  unread: boolean;
  /** Undefined while it is being read. */
  summary: Pick<SessionSummary, "waitingOn" | "lastReply"> | undefined;
  branch: string | null;
  pr: string | null;
  failing: boolean;
}): SecondLineText | null {
  const asks = asksSomething(status);
  if (asks || unread) {
    if (!summary) return { kind: "reading" };
    const reply = oneLine(summary.lastReply);
    const said = asks ? oneLine(summary.waitingOn) ?? (reply && `“${reply}”`) ?? ASKS[status.id] : reply && `“${reply}”`;
    if (said) return { kind: "said", text: said };
  }
  return branch || pr ? { kind: "place", branch, pr, failing } : null;
}

/**
 * Whether the element given to `ref` is in view, or near it, while that is `asked`. The element itself is no state: a
 * row drawn afresh would be drawn twice for it. Without the observer (tests, an old webview) every row counts as in view.
 */
function useInView(asked: boolean): { inView: boolean; ref: (element: HTMLElement | null) => void } {
  const [inView, setInView] = useState(() => typeof IntersectionObserver === "undefined");
  const observer = useRef<IntersectionObserver | null>(null);
  const ref = useCallback((element: HTMLElement | null) => {
    observer.current?.disconnect();
    observer.current = null;
    if (!element || !asked || typeof IntersectionObserver === "undefined") return;
    observer.current = new IntersectionObserver((entries) => setInView(entries[entries.length - 1].isIntersecting), { rootMargin: "64px" });
    observer.current.observe(element);
  }, [asked]);
  return { inView, ref };
}

/**
 * The second line of a local row, and the ref for its element. The words are
 * read only while the line is in view and the chat wants the person or is
 * unread. Opening an unread chat marks it read: the row keeps its words until
 * another is opened or the agent works again, so that the rows below do not
 * move under the pointer.
 */
export function useSecondLine({ session, on, selected, ...facts }: {
  /** The session whose words are shown, of the ones the row stands for. */
  session: SessionEntry;
  /** The person has the line on, and this kind of row has one. */
  on: boolean;
  selected: boolean;
} & Omit<Parameters<typeof secondLine>[0], "summary">) {
  const wanted = on && (facts.unread || asksSomething(facts.status));
  const { inView, ref } = useInView(wanted);
  const summary = useRowSummary(session, wanted && inView);
  const read = useRef<{ id: string; summary: SessionSummary } | null>(null);
  if (summary) read.current = { id: session.id, summary };
  const known = summary ?? (read.current?.id === session.id ? read.current.summary : undefined);
  const now = on ? secondLine({ ...facts, summary: known }) : null;
  const held = useRef<{ id: string; line: SecondLineText } | null>(null);
  if (now?.kind === "said") held.current = { id: session.id, line: now };
  else if (!selected || facts.status.icon === "working" || held.current?.id !== session.id) held.current = null;
  return { line: on && now?.kind !== "said" && now?.kind !== "reading" && held.current ? held.current.line : now, ref };
}

/** One line of 16 px, whatever it says, so a change of its words never moves a row. */
export function SecondLine({ line, lineRef, className }: { line: SecondLineText; lineRef?: (element: HTMLElement | null) => void; className?: string }) {
  return (
    <span ref={lineRef} data-testid="row-second-line" data-kind={line.kind} className={cn("block h-4 w-full min-w-0 truncate text-xs leading-4 text-muted-foreground", className)}>
      {line.kind === "said" ? line.text : line.kind === "place" ? <>
        {line.branch}
        {line.branch && line.pr && " · "}
        {line.pr && <span className={line.failing ? "text-destructive" : undefined}>{line.pr}</span>}
      </> : null}
    </span>
  );
}
