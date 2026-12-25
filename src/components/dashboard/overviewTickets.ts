import type { DashboardSession } from "@terminalx/portable/dashboard";
import type { PipelineHeadline, PipelineSummary } from "@terminalx/portable/pipelineSummary";
import type { SessionStatusInput } from "@terminalx/portable/sessionStatus";
import { ticketsOfToday, type TicketCard, type TicketColumn } from "@terminalx/portable/tickets";
import type { ColumnId } from "@/lib/dashboard";
import { askingFor } from "./AutopilotCard";

/** What the Overview shows of the tickets: which column each is in here, and which sessions they stand for. */

type TicketSession = DashboardSession & { rowStatus?: SessionStatusInput | null; pipeline?: PipelineSummary | null };

export interface TicketView<S extends TicketSession = TicketSession> {
  id: string;
  ticket: TicketCard;
  column: ColumnId;
  headline: PipelineHeadline;
  /** One of its agents asks something: that comes before what its run says. */
  asking: string | null;
  /** The session to open; null where there is none any more. */
  session: S | null;
  /** When it ended, or else when it began, ms. */
  at: number;
  /** It ended after the reader last looked. */
  fresh: boolean;
}

const COLUMN: Record<TicketColumn, ColumnId> = { needs: "needs", working: "working", notStarted: "not-started", done: "done" };

/**
 * Each ticket with the sessions it stands for folded away. Nothing that wants
 * the reader is hidden by that: a ticket whose agent asks something is under
 * Needs you, and a chat that goes on after its ticket is over stays a card of
 * its own.
 */
export function overviewTickets<S extends TicketSession>(cards: readonly TicketCard[], sessions: readonly S[], { now, lookedAt, earlier: withEarlier = false }: { now: Date; lookedAt: number | null; earlier?: boolean }): { views: TicketView<S>[]; folded: Set<string>; earlier: number } {
  const byId = new Map(sessions.map((session) => [session.id, session]));
  const { today, earlier } = ticketsOfToday(cards, now);
  const folded = new Set<string>();
  const views = (withEarlier ? [...today, ...earlier] : today).map((ticket): TicketView<S> => {
    const own = ticket.sessions.flatMap((id) => byId.get(id) ?? []);
    const over = ticket.column === "done";
    const asking = over ? null : own.map(askingFor).find((words) => words !== null) ?? null;
    const quiet = (session: S) => !session.tabs.some((tab) => tab.status === "waiting" || tab.status === "in_progress");
    for (const session of own) if (!over || quiet(session)) folded.add(session.id);
    for (const other of ticket.others) for (const id of other.sessions) if (byId.has(id) && quiet(byId.get(id)!)) folded.add(id);
    return {
      id: `ticket:${ticket.id}`, ticket, column: asking ? "needs" : COLUMN[ticket.column], headline: asking ? { label: asking, tone: "warning" } : ticket.headline, asking,
      session: own[0] ?? null, at: ticket.endedAt ?? ticket.startedAt ?? ticket.takenAt ?? 0,
      fresh: over && lookedAt !== null && ticket.endedAt !== null && ticket.endedAt > lookedAt,
    };
  });
  return { views, folded, earlier: earlier.length };
}

/** "owner/name" of the ticket's repository, for the trackers that keep tickets in one. */
export function ticketRepository(ticket: TicketCard): string | null {
  return /^https:\/\/[^/]+\/(.+?)\/(?:-\/)?issues\//.exec(ticket.issue?.url ?? "")?.[1] ?? null;
}

export function ticketTitle(ticket: TicketCard): string {
  return ticket.issue ? `${ticket.issue.identifier} ${ticket.issue.title}`.trim() : "A ticket without a name";
}

/** How it ended, as far as anybody said: "Merged by TerminalX", "Merged", "Failed". */
export function ticketEnd(ticket: TicketCard): string {
  if (ticket.mergedBy) return ticket.mergedBy === "terminalx" ? "Merged by TerminalX" : "Merged by a person";
  return ticket.headline.label;
}

/** Whether a search finds it: each word somewhere in what its card says. */
export function ticketMatches(ticket: TicketCard, placeName: string, query: string): boolean {
  const text = [ticketTitle(ticket), ticketRepository(ticket), placeName, ticket.pr && `#${ticket.pr.number}`, ticketEnd(ticket)].filter(Boolean).join(" ").toLowerCase();
  return query.trim().toLowerCase().split(/\s+/).every((word) => text.includes(word));
}

/** "2 min 6 s", "1 h 4 min". */
export function spanText(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return seconds % 60 ? `${minutes} min ${seconds % 60} s` : `${minutes} min`;
  return minutes % 60 ? `${Math.floor(minutes / 60)} h ${minutes % 60} min` : `${Math.floor(minutes / 60)} h`;
}

/** The time of day, or the day where it was not today. */
export function whenText(at: number, now: Date): string {
  const date = new Date(at);
  return date.toDateString() === now.toDateString()
    ? date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    : date.toLocaleDateString([], { day: "numeric", month: "short" });
}

/** The table's Status and pull request cells, for a ticket. */
export function ticketSummary({ ticket, headline, column }: TicketView): PipelineSummary {
  const state = ticket.column !== "done" ? "open" as const : ticket.headline.tone === "merged" ? "merged" as const : "closed" as const;
  return {
    group: column === "needs" ? "needs" : column === "working" ? "working" : null, headline, note: ticket.note, issue: null,
    pr: ticket.pr ? { number: ticket.pr.number, url: ticket.pr.url ?? "", state } : null, checks: null, stages: [], readAt: ticket.asOf,
  };
}

