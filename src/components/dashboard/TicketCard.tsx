import { useEffect, useRef } from "react";
import { Cloud, FolderGit2, GitMerge, GitPullRequest, GitPullRequestClosed, Laptop } from "@/icons";
import { MachineIcon } from "@/components/machines/connectionStatus";
import type { PairedMachine } from "@/types/machines";
import { cn } from "@/lib/cn";
import { openExternalWebUrl } from "@/lib/externalUrl";
import { relativeTime } from "@/lib/time";
import type { TicketPlace } from "@terminalx/portable/tickets";
import { ColumnStripe } from "./AgentCard";
import { IssuePill, PipelineChecks, PipelineChip, PipelineLines } from "./AutopilotCard";
import { ticketEnd, ticketOver, ticketRepository, ticketSummary, ticketTitle, whenText, type TicketView } from "./overviewTickets";

export function TicketPlaceIcon({ place, machine, className }: { place: TicketPlace; machine: PairedMachine | null; className?: string }) {
  if (place.kind === "machine") return <MachineIcon machine={machine} className={className} />;
  return place.kind === "cloud" ? <Cloud aria-hidden className={className} /> : <Laptop aria-hidden className={className} />;
}

/** What opening a ticket does: its session where there is one, else its pull request, else the ticket itself. */
export function ticketOpens(view: TicketView): { what: string; url: string | null } | null {
  if (view.session) return { what: "its session", url: null };
  if (view.ticket.pr?.url) return { what: "its pull request", url: view.ticket.pr.url };
  return view.ticket.issue?.url ? { what: "the ticket", url: view.ticket.issue.url } : null;
}

/** One ticket as a card, in place of the sessions that work on it. It looks as an Autopilot session's card does. */
export function TicketCard({ view, placeName, machine, now, otherPlaces, focused, tabbable = focused, focusSignal = 0, onFocus, onOpen, onDismiss }: {
  view: TicketView;
  placeName: string;
  machine: PairedMachine | null;
  now: Date;
  /** Where the other runs on it are, by name. */
  otherPlaces: readonly string[];
  focused: boolean;
  tabbable?: boolean;
  focusSignal?: number;
  onFocus: () => void;
  onOpen: () => void;
  /** Offered for one that failed: nobody else says that it has been dealt with. */
  onDismiss: () => void;
}) {
  const cardRef = useRef<HTMLElement>(null);
  const ref = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!focused) return;
    cardRef.current?.scrollIntoView({ block: "nearest" });
    if (focusSignal > 0) ref.current?.focus({ preventScroll: true });
  }, [focused, focusSignal]);
  const { ticket, column, headline } = view;
  const over = ticketOver(ticket);
  const repository = ticketRepository(ticket);
  const summary = ticketSummary(view);
  // Its session knows the stages of the run; the server's list of cloud runs does not name them.
  const staged = over ? null : view.session?.pipeline ?? null;
  const opens = ticketOpens(view);
  const PrIcon = summary.pr && { open: GitPullRequest, merged: GitMerge, closed: GitPullRequestClosed }[summary.pr.state];
  const older = ticket.others.length;
  return (
    <article
      ref={cardRef}
      data-testid="ticket-card"
      data-ticket={ticket.key}
      onClick={(event) => {
        if (event.target instanceof Element && event.target.closest("button, a")) return;
        onFocus();
        onOpen();
      }}
      className={cn(
        "group relative flex shrink-0 cursor-default flex-col gap-1.5 overflow-hidden rounded-lg bg-card p-2.5 pl-3 text-left shadow-card transition-colors hover:bg-selected/50 focus-within:ring-2 focus-within:ring-inset focus-within:ring-ring/50",
        focused ? "ring-2 ring-inset ring-ring/50" : "hairline",
      )}
    >
      <ColumnStripe column={column} />
      <div className="flex min-w-0 items-start gap-2">
        <button
          ref={ref}
          type="button"
          tabIndex={tabbable ? 0 : -1}
          aria-label={[`Ticket ${ticketTitle(ticket)}`, placeName, over ? ticketEnd(ticket) : headline.label, view.fresh && "new", opens && `opens ${opens.what}`].filter(Boolean).join(", ")}
          onClick={() => { onFocus(); onOpen(); }}
          onFocus={onFocus}
          className="line-clamp-2 min-w-0 flex-1 text-left text-xs font-medium outline-none after:absolute after:inset-0"
        >
          {ticket.issue?.title || ticketTitle(ticket)}
        </button>
        {view.at > 0 && <time dateTime={new Date(view.at).toISOString()} title={new Date(view.at).toLocaleString()} className="shrink-0 text-2xs tabular-nums text-faint">{over ? whenText(view.at, now) : relativeTime(new Date(view.at).toISOString())}</time>}
      </div>
      <div className="flex min-w-0 items-center gap-1">
        {ticket.issue && (ticket.issue.url ? <IssuePill issue={{ ...ticket.issue, url: ticket.issue.url }} /> : <span className="shrink-0 rounded-sm bg-veil-raised px-1.5 py-0.5 font-mono text-2xs text-muted-foreground">{ticket.issue.identifier}</span>)}
        <span className="flex min-w-0 items-center gap-1 px-1 text-2xs text-muted-foreground" title={placeName}>
          <TicketPlaceIcon place={ticket.place} machine={machine} className="size-3 shrink-0" />
          <span className="truncate">{placeName}</span>
        </span>
        {view.fresh && <span className="ml-auto shrink-0 rounded-full bg-info/15 px-1.5 text-2xs text-info">New</span>}
      </div>
      {staged ? <PipelineLines pipeline={staged} asking={view.asking ? { label: view.asking, text: ticket.note } : null} /> : (
        <>
          <div className="flex min-w-0 items-center gap-2">
            <PipelineChip headline={over ? { ...headline, label: ticketEnd(ticket) } : headline} className="flex-1" />
            {ticket.pr && PrIcon && (ticket.pr.url
              ? <button type="button" aria-label={`Open pull request #${ticket.pr.number}`} onClick={(event) => { event.stopPropagation(); void openExternalWebUrl(ticket.pr!.url!); }}
                  className="relative z-10 flex shrink-0 items-center gap-1 rounded-sm text-2xs tabular-nums text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring">
                  <PrIcon aria-hidden className="size-3" />#{ticket.pr.number}
                </button>
              : <span className="shrink-0 text-2xs tabular-nums text-muted-foreground">#{ticket.pr.number}</span>)}
          </div>
          {ticket.note && headline.tone !== "merged" && <p className="line-clamp-2 text-xs leading-snug text-muted-foreground" title={ticket.note}>{ticket.note}</p>}
        </>
      )}
      {ticket.asOf !== null && <p className="text-2xs text-warning">Last read {whenText(ticket.asOf, now)}.{over ? "" : " It may have moved on since."}</p>}
      {ticket.unfinished && (
        <button type="button" aria-label={`Dismiss ${ticketTitle(ticket)}`} title="It leaves Needs you. Nothing changes on GitHub or on the machine." onClick={(event) => { event.stopPropagation(); onDismiss(); }}
          className="relative z-10 self-start rounded-md border border-hairline px-2 py-0.5 text-xs text-muted-foreground outline-none hover:bg-veil-raised hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40">Dismiss</button>
      )}
      <div className="flex min-w-0 items-center gap-1.5 pt-0.5 text-2xs text-faint">
        {repository && <><FolderGit2 aria-hidden className="size-3 shrink-0" /><span className="min-w-0 truncate" title={repository}>{repository.split("/").at(-1)}</span></>}
        {older > 0 && <span className="min-w-0 truncate">{repository && "· "}{older === 1 ? "1 other run" : `${older} other runs`}{otherPlaces.length > 0 && `: ${otherPlaces.join(", ")}`}</span>}
        {staged ? <PipelineChecks checks={staged.checks} /> : ticket.use && <span className="ml-auto shrink-0 tabular-nums" title="Computer time only. Storage and model usage are not included.">{ticket.use}</span>}
      </div>
    </article>
  );
}
