import { useState, type ReactNode } from "react";
import type { CloudAutomationDto, CloudScheduleRun } from "@/lib/api";
import { ExternalLink } from "@/icons";
import { Button } from "@/components/ui/button";
import {
  canStartTicketNow,
  canStopTicket,
  stopTicketQuestion,
  ticketCapReached,
  ticketCounts,
  ticketCountsText,
  ticketPhase,
  ticketSpend,
  ticketSpendText,
  ticketUse,
  ticketWhy,
  type TicketRun,
  type TicketTone,
} from "@terminalx/portable/ticketRuns";
import { runEndText, whenText } from "@/lib/cloudSchedules";
import { openExternalWebUrl } from "@/lib/externalUrl";
import { showError } from "@/lib/errorToasts";
import { cn } from "@/lib/cn";

const PILL: Record<TicketTone, string> = {
  working: "tx-pill-working",
  waiting: "tx-pill-waiting",
  success: "tx-pill-success",
  neutral: "tx-pill-neutral",
};

/** An automation's tickets at work and what they have cost; nothing where the server says neither. What the cost leaves out is said once for the page. */
export function TicketAutomationSummary({ automation }: { automation: Pick<CloudAutomationDto, "tickets" | "spend"> }) {
  const counts = ticketCounts(automation.tickets);
  const spend = ticketSpend(automation.spend);
  if (!counts && !spend) return null;
  const capped = spend !== null && ticketCapReached(spend);
  return (
    <div data-testid="ticket-automation-summary" className="flex flex-col gap-0.5 text-xs">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        {counts && <span className={cn(counts.needsYou ? "font-medium text-foreground" : "text-muted-foreground")}>{ticketCountsText(counts)}</span>}
        {spend && <span className="tabular-nums text-muted-foreground">{ticketSpendText(spend)}</span>}
        {capped && <span className="tx-status-pill tx-pill-waiting text-2xs">Daily cap reached</span>}
      </div>
      {capped && <p className="text-2xs text-muted-foreground">Nothing new starts and no sleeping VM is woken by itself until the 24 hours move on, or somebody raises the cap.</p>}
    </div>
  );
}

export function WebLink({ url, label, children }: { url: string | null; label: string; children: ReactNode }) {
  if (!url) return <>{children}</>;
  return (
    <button type="button" aria-label={label} onClick={() => openLink(url)}
      className="inline-flex max-w-full items-center gap-1 rounded text-left underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/40">
      {children}
      <ExternalLink aria-hidden className="size-3 shrink-0 text-muted-foreground" />
    </button>
  );
}

const ticketName = (ticket: TicketRun["ticket"]) => (ticket ? `#${ticket.number}` : "this ticket");

const openLink = (url: string) => void openExternalWebUrl(url).catch((error) => showError("Could not open the link", error));

/**
 * One ticket's run: the ticket, where it stands, why it waits, its pull
 * request and what it has used, with the next step for its phase as the
 * button. `children` is what else every run's row has: its branch and archive.
 */
export function TicketRunRow({ run, ticket, spend, busy, onStop, onStartNow, onOpen, children }: {
  run: CloudScheduleRun;
  ticket: TicketRun;
  /** The currency of the automation's spend; without one a cost is not shown rather than guessed. */
  spend: { currency: string; mixed: boolean } | null;
  busy: boolean;
  onStop: () => Promise<void>;
  onStartNow: () => Promise<void>;
  /** Opens the run's workspace; null while it has none. */
  onOpen: (() => void) | null;
  children?: ReactNode;
}) {
  const [confirming, setConfirming] = useState<"stop" | "start" | null>(null);
  const phase = ticketPhase(ticket.phase);
  const question = stopTicketQuestion(ticket);
  const why = ticketWhy(ticket) ?? (ticket.over ? runEndText(run.category) : null);
  // A stopped workspace opens as it is, with a button to start it; the meter runs from there on.
  const wakes = onOpen && (ticket.vmAsleep || ticket.phase === "asleep") ? "After opening, Start workspace wakes the VM; machine time counts again." : null;
  const used = [ticketUse(ticket, spend), wakes].filter(Boolean).join(" · ");
  const pullRequest = ticket.phase === "ready" ? ticket.pr?.url ?? null : null;
  const answers = !ticket.over && (ticket.phase === "needs-you" || (ticket.needs === "person" && ticket.phase !== "ready"));
  const act = async (work: () => Promise<void>) => {
    await work();
    setConfirming(null);
  };
  // A run that ended without a result on GitHub: what it wrote lies on its VM alone.
  const leftOver = ticket.over && ["failed", "canceled", "cancelled"].includes(run.state) && onOpen && !run.archivedAt
    ? `Work that was not pushed is still on this VM${run.archiveAt ? ` until ${whenText(run.archiveAt)}, then in the archive` : ""}.`
    : null;
  return (
    <li data-testid={`automation-run-${run.id}`} className="flex min-w-0 flex-col gap-1.5 rounded-lg border border-hairline bg-well/50 px-3 py-2 text-2xs">
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
        <div className="flex min-w-0 flex-1 basis-56 items-start gap-2">
          <span className="flex shrink-0 flex-col items-start gap-0.5">
            <span className={cn("tx-status-pill text-2xs", PILL[phase.tone])}>{phase.label}</span>
            {ticket.vmAsleep && <span className="px-1.5 text-muted-foreground">VM asleep</span>}
            {ticket.vmStillOn && <span className="px-1.5 font-medium text-foreground">VM still on</span>}
          </span>
          <span className="min-w-0 text-xs font-medium text-foreground wrap-anywhere">
            {ticket.ticket
              ? <WebLink url={ticket.ticket.url} label={`Open ticket #${ticket.ticket.number} on GitHub`}><span className="min-w-0 wrap-anywhere">#{ticket.ticket.number} {ticket.ticket.title}</span></WebLink>
              : "Ticket not named by the server"}
          </span>
        </div>
        <span className="flex max-w-full shrink-0 flex-wrap items-center gap-1.5">
          {canStartTicketNow(ticket) && <Button size="xs" variant="secondary" disabled={busy} aria-label={`Start ${ticketName(ticket.ticket)} now`} onClick={() => setConfirming("start")}>Start now</Button>}
          {canStopTicket(ticket) && <Button size="xs" variant="ghost" className="hover:text-destructive" disabled={busy} aria-label={`Stop ${ticketName(ticket.ticket)}`} onClick={() => setConfirming("stop")}>Stop</Button>}
          {pullRequest && <Button size="xs" variant="secondary" onClick={() => openLink(pullRequest)}>Open pull request <ExternalLink /></Button>}
          {onOpen && (
            <Button size="xs" variant={pullRequest ? "ghost" : "secondary"} title={wakes ?? undefined} onClick={onOpen}>
              {answers ? "Open and answer" : "Open run workspace"} <ExternalLink />
            </Button>
          )}
        </span>
      </div>
      {why && <p className="leading-relaxed text-muted-foreground wrap-anywhere">{why}</p>}
      {(ticket.pr || used) && (
        <p className="flex flex-wrap items-center gap-x-2 gap-y-0.5 tabular-nums text-muted-foreground">
          {ticket.pr && <WebLink url={ticket.pr.url} label={`Open pull request #${ticket.pr.number} on GitHub`}>Pull request #{ticket.pr.number}</WebLink>}
          {used && <span>{used}</span>}
        </p>
      )}
      {leftOver && <p className="text-muted-foreground">{leftOver}</p>}
      {ticket.skippedEvents > 0 && <p className="text-muted-foreground">{ticket.skippedEvents === 1 ? "One more event" : `${ticket.skippedEvents} more events`} on this ticket started nothing, since this run {ticket.over ? "had" : "has"} it.</p>}
      {children}
      {confirming === "stop" && (
        <div role="alert" className="flex flex-wrap items-center gap-2 rounded-xl border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-foreground">
          <span className="min-w-0 flex-1 basis-56">{question.title} {question.body}</span>
          <Button size="xs" variant="destructive" disabled={busy} onClick={() => void act(onStop)}>{question.action}</Button>
          <Button size="xs" variant="ghost" disabled={busy} onClick={() => setConfirming(null)}>Keep it</Button>
        </div>
      )}
      {confirming === "start" && (
        <div role="alert" className="flex flex-wrap items-center gap-2 rounded-xl border border-warning/30 bg-warning/10 px-3 py-2 text-xs text-foreground">
          <span className="min-w-0 flex-1 basis-56">Start {ticketName(ticket.ticket)} now? Its VM runs beside those already at work, above the number set for this automation, and is billed. The spending caps still hold.</span>
          <Button size="xs" variant="accent" disabled={busy} onClick={() => void act(onStartNow)}>Start now</Button>
          <Button size="xs" variant="ghost" disabled={busy} onClick={() => setConfirming(null)}>Let it wait</Button>
        </div>
      )}
    </li>
  );
}
