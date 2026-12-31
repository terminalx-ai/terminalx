import { useCallback, useEffect, useRef, useState } from "react";
import { cloudTicket, oneCardEach, type TicketCard } from "@terminalx/portable/tickets";
import { liveTickets, ticketCounts } from "@terminalx/portable/ticketRuns";
import { CloudApiError, type CloudApi } from "../cloud/api";
import type { ReadState } from "../data/desk";

/** How often the tickets are looked at while the front desk is on screen. The server itself looks once a minute. */
const AGAIN_MS = 60_000;
/** How long a run that failed by itself is asked about here: the phone has no way to put one aside. */
const FAILED_FOR_MS = 7 * 24 * 60 * 60_000;

/** A ticket of an organization's automation, with where its page and its VM are. */
export interface CloudTicket { orgId: string; automationId: string; workspaceId: string | null; card: TicketCard }
export interface OrgTickets { state: ReadState; tickets: readonly CloudTicket[] }
type TicketApi = Pick<CloudApi, "managesOrgSchedules" | "listOrgSchedules" | "listOrgScheduleRuns">;

/** What somebody may not see is no ticket of theirs, and no failure. */
const notTheirs = (cause: unknown) => cause instanceof CloudApiError && (cause.status === 403 || cause.status === 404);

/** The tickets of one organization, from the server's own list. No VM is asked or woken. */
export async function readOrgTickets(api: TicketApi, orgId: string, now: number, kept: Map<string, { seen: string; tickets: CloudTicket[] }>): Promise<CloudTicket[]> {
  const schedules = await api.listOrgSchedules(orgId).catch((cause: unknown) => { if (notTheirs(cause)) return []; throw cause; });
  const lists = await Promise.all(schedules.map(async (schedule): Promise<CloudTicket[]> => {
    const counts = ticketCounts(schedule.tickets);
    if (!counts) return [];
    // While none is at work and the list says what it said, its runs are what they were.
    const seen = JSON.stringify([schedule.updatedAt, counts, schedule.lastRun?.id, schedule.lastRun?.state]);
    const before = kept.get(`${orgId}/${schedule.id}`);
    if (before?.seen === seen && !liveTickets(counts)) return before.tickets;
    const runs = await api.listOrgScheduleRuns(orgId, schedule.id);
    const cards = runs.flatMap((run) => { const card = cloudTicket({ kind: "cloud", id: orgId }, run); return card ? [{ card, workspaceId: run.workspaceId ?? null }] : []; });
    const workspaceOf = new Map(cards.map(({ card, workspaceId }) => [card.id, workspaceId]));
    const tickets = oneCardEach(cards.map(({ card }) => card)).map((card): CloudTicket => ({ orgId, automationId: schedule.id, workspaceId: workspaceOf.get(card.id) ?? null, card }));
    kept.set(`${orgId}/${schedule.id}`, { seen, tickets });
    return tickets;
  }));
  return lists.flat().filter(({ card }) => card.column === "needs" && !(card.unfinished && card.endedAt !== null && now - card.endedAt > FAILED_FOR_MS));
}

/**
 * The tickets of every organization that wait for a person, followed while the desk is on screen. An organization
 * that could not be read keeps what it said last and is told apart: whether more waits there is not known.
 */
export function useCloudTickets(api: TicketApi | null, orgIds: readonly string[], on: boolean): { orgs: Readonly<Record<string, OrgTickets>>; again: () => void } {
  const [orgs, setOrgs] = useState<Record<string, OrgTickets>>({});
  const [turn, setTurn] = useState(0);
  const kept = useRef(new Map<string, { seen: string; tickets: CloudTicket[] }>());
  const ids = JSON.stringify(orgIds);
  // Before the first list the server has not said whether it has automations: `ids` is empty until then.
  const offers = typeof api?.managesOrgSchedules === "function" && api.managesOrgSchedules();
  useEffect(() => {
    if (!on || !api || !offers) return;
    let live = true;
    const read = () => {
      for (const orgId of JSON.parse(ids) as string[]) {
        void readOrgTickets(api, orgId, Date.now(), kept.current).then(
          (tickets) => { if (live) setOrgs((current) => ({ ...current, [orgId]: { state: "read", tickets } })); },
          () => { if (live) setOrgs((current) => ({ ...current, [orgId]: { state: "failed", tickets: current[orgId]?.tickets ?? [] } })); },
        );
      }
    };
    read();
    const timer = setInterval(read, AGAIN_MS);
    return () => { live = false; clearInterval(timer); };
  }, [api, ids, offers, on, turn]);
  const again = useCallback(() => setTurn((count) => count + 1), []);
  const shown = offers ? Object.fromEntries((JSON.parse(ids) as string[]).map((id) => [id, orgs[id] ?? { state: "asking" as const, tickets: [] }])) : {};
  const key = JSON.stringify(shown);
  const [stable, setStable] = useState<{ key: string; value: Record<string, OrgTickets> }>({ key, value: shown });
  if (stable.key !== key) setStable({ key, value: shown });
  return { orgs: stable.key === key ? stable.value : shown, again };
}
