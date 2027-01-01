import { ticketsOfToday, type TicketCard } from "@terminalx/portable/tickets";
import { ChevronDown, Circle, CircleCheck, GitMerge, GitPullRequest } from "@/icons";
import { ticketEnd, ticketTitle, whenText } from "@/components/dashboard/overviewTickets";
import { cn } from "@/lib/cn";
import { openExternalWebUrl } from "@/lib/externalUrl";
import { useTicketsAtAGlance } from "@/lib/tickets";
import { parseCloudWorkspaceKey, type CloudProject } from "@/types/target";
import { useFold } from "../useFold";

/**
 * The organization's tickets that ended today and have no row of their own any
 * more: a cloud workspace is archived after the merge, and its session leaves
 * the list with it. They stay until the end of the day, with their pull
 * request. One whose workspace is still listed is not named twice.
 */
export function finishedTickets(cards: readonly TicketCard[], orgId: string, projects: readonly CloudProject[], now: Date): TicketCard[] {
  const listed = new Set(projects.flatMap((project) => project.workspaces.map((node) => node.item.workspace.id)));
  const hasRow = (card: TicketCard) => card.sessions.some((id) => listed.has(parseCloudWorkspaceKey(id)?.workspaceId ?? ""));
  return ticketsOfToday(cards, now).today
    .filter((card) => card.column === "done" && card.place.kind === "cloud" && card.place.id === orgId && !hasRow(card))
    .sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0));
}

export function FinishedCloudTickets({ orgId, projects }: { orgId: string; projects: readonly CloudProject[] }) {
  const { cards } = useTicketsAtAGlance();
  const [open, toggle] = useFold(`cloud-finished-tickets:${orgId}`, true);
  const now = new Date();
  const tickets = finishedTickets(cards, orgId, projects, now);
  if (!tickets.length) return null;
  const label = `Finished today (${tickets.length})`;
  return (
    <div role="group" aria-label={label} className="mb-1" data-testid="cloud-finished-tickets">
      <button
        type="button"
        onClick={(event) => {
          if (event.detail > 0) event.currentTarget.blur();
          toggle();
        }}
        aria-expanded={open}
        title="Tickets that ended today. They leave this list at the end of the day."
        className="flex h-8 w-full min-w-0 items-center gap-2 rounded-lg px-2 text-left text-muted-foreground outline-none transition-colors hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"
      >
        <CircleCheck aria-hidden className="size-4 shrink-0 text-faint" />
        <span className="min-w-0 flex-1 truncate text-body">{label}</span>
        <ChevronDown aria-hidden className={cn("size-3 shrink-0 text-faint transition-transform", !open && "-rotate-90")} />
      </button>
      {open && (
        <ul className="ml-[15px] flex flex-col gap-px border-l border-hairline pl-1.5">
          {tickets.map((ticket) => <FinishedTicketRow key={ticket.id} ticket={ticket} now={now} />)}
        </ul>
      )}
    </div>
  );
}

function FinishedTicketRow({ ticket, now }: { ticket: TicketCard; now: Date }) {
  const { pr } = ticket;
  const merged = ticket.headline.tone === "merged";
  const url = pr?.url ?? ticket.issue?.url ?? null;
  // "A person stopped it" tells more than "Ended", where the server said why.
  const end = !merged && ticket.note ? ticket.note.replace(/\.$/, "") : ticketEnd(ticket);
  const at = ticket.endedAt === null ? null : whenText(ticket.endedAt, now);
  // One that ended without a merge may have left its pull request open: the plain sign says neither.
  const Icon = pr ? (merged ? GitMerge : GitPullRequest) : merged ? CircleCheck : Circle;
  const content = (
    <>
      <span className="flex min-w-0 items-center gap-2">
        <Icon aria-hidden className="size-3 shrink-0 text-faint" />
        <span className="min-w-0 flex-1 truncate text-body">{ticket.issue?.title || ticketTitle(ticket)}</span>
        {pr && <span className="shrink-0 text-support tabular-nums text-faint">#{pr.number}</span>}
      </span>
      <span className="flex min-w-0 gap-1 pl-5 text-support text-faint">
        <span className="min-w-0 truncate">{end}</span>
        {at && <span className="shrink-0">· {at}</span>}
      </span>
    </>
  );
  const row = "flex w-full min-w-0 flex-col items-stretch rounded-lg px-2 py-1.5 text-left";
  const title = `${ticketTitle(ticket)}\n${end}`;
  return (
    <li data-testid="cloud-finished-ticket" data-ticket={ticket.key}>
      {url ? (
        <button
          type="button"
          onClick={() => void openExternalWebUrl(url)}
          title={title}
          aria-label={[ticketTitle(ticket), end, at, pr?.url ? `opens pull request #${pr.number}` : "opens the ticket"].filter(Boolean).join(", ")}
          className={cn(row, "outline-none transition-colors hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50")}
        >
          {content}
        </button>
      ) : <div className={row} title={title}>{content}</div>}
    </li>
  );
}
