import { useImperativeHandle, useRef, type Ref } from "react";
import { cn } from "@/lib/cn";
import type { PairedMachine } from "@/types/machines";
import { PipelineChip } from "./AutopilotCard";
import type { SessionTableHandle } from "./SessionTable";
import { TicketPlaceIcon } from "./TicketCard";
import { spanText, ticketEnd, ticketOver, ticketTitle, whenText, type TicketView } from "./overviewTickets";

const HEADS = ["Ticket", "Where", "State", "PR", "Took", "At", "Machine"] as const;
/** Fixed for all but the ticket, which takes the rest: at least 240 of the 950 the table has beside the Views at 1440. */
const WIDTHS = [undefined, 132, 172, 62, 84, 92, 168];

/** The tickets as a table. A person's own computers cost nothing here, so their Machine is empty. */
export function TicketTable({ rows, navigationRef, selectedId, onFocus, onOpen, placeName, machineOf, now }: {
  rows: readonly TicketView[];
  navigationRef?: Ref<SessionTableHandle>;
  selectedId: string | null;
  onFocus: (id: string) => void;
  onOpen: (id: string) => void;
  placeName: (place: TicketView["ticket"]["place"]) => string;
  machineOf: (place: TicketView["ticket"]["place"]) => PairedMachine | null;
  now: Date;
}) {
  const body = useRef<HTMLTableSectionElement>(null);
  useImperativeHandle(navigationRef, () => ({ focusRow: (id) => [...(body.current?.rows ?? [])].find((row) => row.dataset.ticketRow === id)?.focus() }), []);
  const tabbable = rows.some((row) => row.id === selectedId) ? selectedId : rows[0]?.id;
  // Nothing to say is an empty cell: a dash is one more thing to read.
  const none = null;
  return (
    <div className="min-h-0 min-w-0 flex-1 overflow-auto scrollbar-thin px-4 pb-4">
      <table aria-label="Tickets" className="w-full min-w-[930px] table-fixed border-collapse text-left text-dense">
        <colgroup>{HEADS.map((head, index) => <col key={head} style={{ width: WIDTHS[index] }} />)}</colgroup>
        <thead className="sticky top-0 z-10 bg-background">
          <tr className="h-9">{HEADS.map((head) => <th key={head} scope="col" className="border-b border-hairline px-3 text-support font-medium text-faint">{head}</th>)}</tr>
        </thead>
        <tbody ref={body}>
          {rows.map((view) => {
            const { ticket } = view;
            const over = ticketOver(ticket);
            const state = over ? { ...view.headline, label: ticketEnd(ticket) } : view.headline;
            const cells = [
              <span key="ticket" className="block truncate" title={ticketTitle(ticket)}><span className="text-muted-foreground">{ticket.issue?.identifier}</span> <span className="font-medium">{ticket.issue?.title || "A ticket without a name"}</span></span>,
              <span key="where" className="flex min-w-0 items-center gap-1.5 text-muted-foreground"><TicketPlaceIcon place={ticket.place} machine={machineOf(ticket.place)} className="size-[13px] shrink-0" /><span className="truncate" title={placeName(ticket.place)}>{placeName(ticket.place)}</span></span>,
              <PipelineChip key="state" headline={state} className="font-normal" title={[state.label, ticket.note, ticket.asOf !== null && `Last read ${whenText(ticket.asOf, now)}.`].filter(Boolean).join("\n")} />,
              ticket.pr ? `#${ticket.pr.number}` : none,
              over && ticket.startedAt !== null && ticket.endedAt !== null ? spanText(ticket.endedAt - ticket.startedAt) : none,
              view.at ? <time key="at" dateTime={new Date(view.at).toISOString()} title={new Date(view.at).toLocaleString()}>{whenText(view.at, now)}</time> : none,
              ticket.use ?? none,
            ];
            return (
              <tr key={view.id} data-ticket-row={view.id} tabIndex={view.id === tabbable ? 0 : -1} onFocus={() => onFocus(view.id)} onClick={() => { onFocus(view.id); onOpen(view.id); }}
                onKeyDown={(event) => {
                  if (event.key !== "Enter" && event.key !== " ") return;
                  event.preventDefault();
                  event.stopPropagation();
                  onOpen(view.id);
                }}
                className={cn("h-11 scroll-mt-9 cursor-default border-b border-hairline tabular-nums outline-none hover:bg-selected/50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50", selectedId === view.id && "bg-selected/50 ring-2 ring-inset ring-ring/50")}>
                {cells.map((cell, index) => <td key={HEADS[index]} className="truncate whitespace-nowrap px-3 py-0">{cell}</td>)}
              </tr>
            );
          })}
          {!rows.length && <tr><td colSpan={HEADS.length} className="p-8 text-center text-muted-foreground">No tickets match your search and filters.</td></tr>}
        </tbody>
      </table>
    </div>
  );
}
