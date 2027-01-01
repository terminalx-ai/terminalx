import type { ReactNode } from "react";
import type { TicketsState, UnreadPlace } from "@/lib/tickets";
import { whenText, type TicketView } from "./overviewTickets";

/** What is missing or old, in a sentence for each place; nothing for one that is only being asked. */
function unreadText({ why, asOf, blank }: UnreadPlace, name: string, now: Date): string | null {
  // What is here is what was last read; or nothing is, and then nobody may take that for "nothing waits".
  const last = `${blank ? ": its tickets are not shown" : ""}${asOf === null ? "" : `, last read ${whenText(asOf, now)}`}`;
  if (why === "away") return blank ? `${name} is not connected: its tickets appear again when it is` : `${name} is not connected${last}`;
  if (why === "failed") return `${name} could not be read${last}`;
  if (why === "old") return `${name} needs a newer TerminalX to show its tickets`;
  return null;
}

/** The line above the columns: what the tickets came to today, and which places it could not ask. */
export function TicketDay({ views, unread, hidden, placeName, now, children }: {
  views: readonly TicketView[];
  unread: TicketsState["unread"];
  /** Names of organizations that are hidden from the sidebar, but whose tickets are here. */
  hidden: readonly string[];
  placeName: (place: UnreadPlace["place"]) => string;
  now: Date;
  children?: ReactNode;
}) {
  const count = (test: (view: TicketView) => boolean) => views.filter(test).length;
  const merged = count((view) => view.ticket.column === "done" && view.ticket.headline.tone === "merged");
  const parts = [
    [count((view) => view.column === "needs"), "waiting for you"], [count((view) => view.column === "working"), "working"], [count((view) => view.column === "not-started"), "queued"],
    [merged, "merged"], [count((view) => view.column === "done") - merged, "ended without a merge"], [count((view) => view.fresh), "new since you looked"],
  ].filter(([n]) => n);
  const missing = unread.flatMap((place) => unreadText(place, placeName(place.place), now) ?? []);
  // A day without tickets is nothing to say.
  if (!views.length && !hidden.length && !missing.length && !children) return null;
  return (
    <div role="group" aria-label="Tickets today" className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 text-support text-muted-foreground">
      {(views.length > 0 || hidden.length > 0 || !!children) && <span className="font-medium text-foreground">{views.length ? `${views.length} ${views.length === 1 ? "ticket" : "tickets"} today` : "No tickets today"}</span>}
      {parts.length > 0 && <span className="tabular-nums">{parts.map(([n, words]) => `${n} ${words}`).join(" · ")}</span>}
      {hidden.length > 0 && <span className="text-faint">With {hidden.join(", ")}, hidden in the sidebar</span>}
      {missing.length > 0 && <span className="text-warning">{missing.join(" · ")}</span>}
      {children && <span className="ms-auto">{children}</span>}
    </div>
  );
}
