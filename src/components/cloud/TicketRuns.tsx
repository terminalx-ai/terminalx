import { useState, type ReactNode } from "react";
import type { CloudAutomationDto, CloudScheduleRun } from "@/lib/api";
import { ExternalLink } from "@/icons";
import { Button } from "@/components/ui/button";
import {
  COMPUTE_ONLY,
  awakeText,
  canStartTicketNow,
  canStopTicket,
  spendMoney,
  ticketCapReached,
  ticketCounts,
  ticketCountsText,
  ticketPhase,
  ticketSpend,
  ticketSpendText,
  ticketWhy,
  type TicketRun,
  type TicketTone,
} from "@terminalx/portable/ticketRuns";
import { runEndText } from "@/lib/cloudSchedules";
import { openExternalWebUrl } from "@/lib/externalUrl";
import { showError } from "@/lib/errorToasts";
import { cn } from "@/lib/cn";

const PILL: Record<TicketTone, string> = {
  working: "tx-pill-working",
  waiting: "tx-pill-waiting",
  success: "tx-pill-success",
  neutral: "tx-pill-neutral",
};

/** An automation's tickets at work and what they have cost; nothing where the server says neither. */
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
      {spend && <p className="text-2xs text-muted-foreground">{COMPUTE_ONLY}</p>}
    </div>
  );
}

function WebLink({ url, label, children }: { url: string | null; label: string; children: ReactNode }) {
  if (!url) return <>{children}</>;
  return (
    <button type="button" aria-label={label} onClick={() => void openExternalWebUrl(url).catch((error) => showError("Could not open the link", error))}
      className="inline-flex max-w-full items-center gap-1 rounded text-left underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/40">
      {children}
      <ExternalLink aria-hidden className="size-3 shrink-0 text-muted-foreground" />
    </button>
  );
}

const ticketName = (ticket: TicketRun["ticket"]) => (ticket ? `#${ticket.number}` : "this ticket");

/**
 * One ticket's run: the ticket, where it stands, why it waits, its pull
 * request and what it has used. `children` is what every run's row has: its
 * workspace, branch and archive.
 */
export function TicketRunRow({ run, ticket, spend, busy, onStop, onStartNow, workspace, children }: {
  run: CloudScheduleRun;
  ticket: TicketRun;
  /** The currency of the automation's spend; without one a cost is not shown rather than guessed. */
  spend: { currency: string; mixed: boolean } | null;
  busy: boolean;
  onStop: () => Promise<void>;
  onStartNow: () => Promise<void>;
  /** The button that opens the run's workspace, or that it has none yet. */
  workspace: ReactNode;
  children?: ReactNode;
}) {
  const [confirming, setConfirming] = useState<"stop" | "start" | null>(null);
  const phase = ticketPhase(ticket.phase);
  const why = ticketWhy(ticket) ?? (ticket.over ? runEndText(run.category) : null);
  const used = [
    ticket.awakeSeconds !== null ? `Awake ${awakeText(ticket.awakeSeconds)}` : null,
    ticket.costMicros !== null && spend ? `${spendMoney(ticket.costMicros, spend)}${spend.mixed ? " USD or EUR" : ""}` : null,
  ].filter(Boolean).join(" · ");
  const act = async (work: () => Promise<void>) => {
    await work();
    setConfirming(null);
  };
  return (
    <li data-testid={`automation-run-${run.id}`} className="flex min-w-0 flex-col gap-1.5 rounded-lg border border-hairline bg-well/50 px-3 py-2 text-2xs">
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
        <div className="flex min-w-0 flex-1 basis-56 items-start gap-2">
          <span className="flex shrink-0 flex-col items-start gap-0.5">
            <span className={cn("tx-status-pill text-2xs", PILL[phase.tone])}>{phase.label}</span>
            {ticket.vmAsleep && <span className="px-1.5 text-muted-foreground">VM asleep</span>}
          </span>
          <span className="min-w-0 text-xs font-medium text-foreground wrap-anywhere">
            {ticket.ticket
              ? <WebLink url={ticket.ticket.url} label={`Open ticket #${ticket.ticket.number} on GitHub`}><span className="min-w-0 wrap-anywhere">#{ticket.ticket.number} {ticket.ticket.title}</span></WebLink>
              : "Ticket not named by the server"}
          </span>
        </div>
        <span className="flex shrink-0 flex-wrap items-center gap-1.5">
          {canStartTicketNow(ticket) && <Button size="xs" variant="secondary" disabled={busy} aria-label={`Start ${ticketName(ticket.ticket)} now`} onClick={() => setConfirming("start")}>Start now</Button>}
          {canStopTicket(ticket) && <Button size="xs" variant="ghost" className="hover:text-destructive" disabled={busy} aria-label={`Stop ${ticketName(ticket.ticket)}`} onClick={() => setConfirming("stop")}>Stop</Button>}
          {workspace}
        </span>
      </div>
      {why && <p className="leading-relaxed text-muted-foreground wrap-anywhere">{why}</p>}
      {(ticket.pr || used) && (
        <p className="flex flex-wrap items-center gap-x-2 gap-y-0.5 tabular-nums text-muted-foreground">
          {ticket.pr && <WebLink url={ticket.pr.url} label={`Open pull request #${ticket.pr.number} on GitHub`}>Pull request #{ticket.pr.number}</WebLink>}
          {used && <span>{used}</span>}
        </p>
      )}
      {children}
      {confirming === "stop" && (
        <div role="alert" className="flex flex-wrap items-center gap-2 rounded-xl border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-foreground">
          <span className="min-w-0 flex-1 basis-56">Stop {ticketName(ticket.ticket)}? Autopilot ends, its VM is put to sleep and the ticket is free to be taken again. An open pull request stays open.</span>
          <Button size="xs" variant="destructive" disabled={busy} onClick={() => void act(onStop)}>Stop the ticket</Button>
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
