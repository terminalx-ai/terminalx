import { useSyncExternalStore } from "react";
import { listen } from "@tauri-apps/api/event";
import { cloudTicket, computerTickets, oneCardEach, settle, type TicketCard, type TicketPlace } from "@terminalx/portable/tickets";
import { TICKET_EVENT, liveTickets, ticketActive, ticketCounts, ticketRun, ticketSpend } from "@terminalx/portable/ticketRuns";
import { getAccount, subscribeAccount } from "@/lib/account";
import { api, type CloudAutomationDto, type CloudScheduleRun } from "@/lib/api";
import { getAutomationStore, loadAutomationRuns, subscribeAutomationStore } from "@/lib/automations";
import { cloudOrgArg, liveCloudOrgIds } from "@/lib/cloudCatalog";
import { connectedCloudClient } from "@/lib/cloudConnections";
import { getDataPrivacy, subscribeDataPrivacy } from "@/lib/dataPrivacy";
import { getIssuePipelines, subscribeIssuePipelines } from "@/lib/issuePipeline";
import { AUTOMATIONS_CAPABILITY, getMachineAutomations, subscribeMachinePipelines } from "@/lib/machineAutomations";
import { getMachineConnections, subscribeMachineConnections } from "@/lib/machineConnections";
import { TICKETS_REFRESH_MS } from "@/lib/ticketRefresh";
import { cloudSessionKey, cloudWorkspaceKey } from "@/types/target";
import type { Automation } from "@/types/automations";
import type { IssuePipeline } from "@/types/issuePipeline";

/**
 * Every ticket of every place in one list: this computer's, the paired
 * machines' and those of the cloud organizations, the ones hidden from the
 * sidebar too.
 *
 * - Looking never costs money. A cloud ticket is known from the server's list
 *   of runs alone: nothing here connects to a workspace, reads its chat or
 *   wakes its machine.
 * - What cannot be asked is never an empty list. Its tickets stay as they
 *   were last read, with the time of that, and the place is named in `unread`.
 * - What somebody may not see is not shown, and is no error.
 * - Nothing is read while no part of the window shows tickets, and the cloud
 *   is not read while the window is hidden.
 */

export type UnreadReason =
  /** Asked, and not answered yet. */
  | "asking"
  /** A paired machine that is not connected. */
  | "away"
  /** A paired machine whose TerminalX does not tell of its automations. */
  | "old"
  /** It was asked and could not say. */
  | "failed";

export interface UnreadPlace {
  place: TicketPlace;
  why: UnreadReason;
  /** When it last answered; null for never. */
  asOf: number | null;
}

export interface TicketsState {
  /** One card for each ticket. */
  cards: readonly TicketCard[];
  /** The places whose tickets are missing here, or are only what was last known. */
  unread: readonly UnreadPlace[];
  /** Some place works on tickets, or did: with none, nobody needs to hear of them. */
  inUse: boolean;
}

/** An organization none of whose tickets can change is still asked now and then: somebody may have made an automation. */
export const QUIET_REFRESH_MS = 5 * 60_000;

interface CloudAutomationTickets {
  row: CloudAutomationDto;
  runs: CloudScheduleRun[];
  /** What the list said when the runs were read: while it says the same and nothing is at work, they are not read again. */
  seen: string | null;
  /** When the runs were last read, ms; null for never. */
  readAt: number | null;
  failed: boolean;
}

interface CloudOrg {
  automations: Record<string, CloudAutomationTickets>;
  readAt: number | null;
  askedAt: number;
  failed: boolean;
}

const HERE: TicketPlace = { kind: "here", id: "" };

let orgs: Record<string, CloudOrg> = {};
/** This computer's automations whose runs could not be read, and those that were. */
let localRuns: Record<string, "asking" | "read" | "failed"> = {};
let state: TicketsState = { cards: [], unread: [], inUse: false };
const listeners = new Set<() => void>();
let stop: (() => void) | null = null;

const worksOnTickets = (automation: Automation) => !!automation.issueTrigger || !!automation.eventTrigger;

// ---- what somebody has dealt with ------------------------------------------------

const DEALT_KEY = "terminalx.tickets.v1";
/** Enough for years of failures; the oldest go first. */
const DISMISSED_KEPT = 500;

interface Dealt {
  /** What failed before the day tickets were first shown here is history, and asks for nobody. */
  since: number;
  /** The runs dismissed on this computer, by card id. Nothing of it goes to GitHub or the server. */
  dismissed: string[];
}

let dealt: Dealt | null = null;

function dealtWith(): Dealt {
  if (dealt) return dealt;
  let saved: Partial<Dealt> | null = null;
  try {
    saved = JSON.parse(localStorage.getItem(DEALT_KEY) ?? "null") as Partial<Dealt> | null;
  } catch {
    // Unreadable: begin anew.
  }
  const now = new Date();
  dealt = {
    since: typeof saved?.since === "number" ? saved.since : new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime(),
    dismissed: Array.isArray(saved?.dismissed) ? saved.dismissed.filter((id) => typeof id === "string") : [],
  };
  if (typeof saved?.since !== "number") keepDealt();
  return dealt;
}

function keepDealt() {
  try {
    localStorage.setItem(DEALT_KEY, JSON.stringify(dealt));
  } catch {
    // Kept for this window.
  }
}

/** A person has seen that this run failed: its ticket asks for nobody any more. */
export function dismissTicket(id: string) {
  const before = dealtWith();
  dealt = { ...before, dismissed: [...before.dismissed.filter((each) => each !== id), id].slice(-DISMISSED_KEPT) };
  keepDealt();
  publish();
}

const settled = (card: TicketCard) => {
  const { since, dismissed } = dealtWith();
  return card.unfinished && (dismissed.includes(card.id) || (card.endedAt ?? 0) < since) ? settle(card) : card;
};

// ---- one list ------------------------------------------------------------------

const since = (cards: TicketCard[], asOf: number | null) => (asOf === null ? cards : cards.map((card) => ({ ...card, asOf })));

function computers(pipelines: readonly IssuePipeline[], unread: UnreadPlace[]): TicketCard[] {
  const { automations, runs, loaded } = getAutomationStore();
  const local = automations.filter(worksOnTickets);
  if (!loaded || local.some(({ id }) => localRuns[id] === "asking" && !runs[id])) unread.push({ place: HERE, why: "asking", asOf: null });
  else if (local.some(({ id }) => localRuns[id] === "failed")) unread.push({ place: HERE, why: "failed", asOf: null });
  const cards = computerTickets(HERE, local.flatMap(({ id }) => runs[id] ?? []), pipelines.filter((pipeline) => !pipeline.cloud && !pipeline.place));

  const connections = getMachineConnections();
  const { machines } = getMachineAutomations();
  for (const { machineId } of connections.machines) {
    const place: TicketPlace = { kind: "machine", id: machineId };
    const entry = machines[machineId];
    const current = entry?.source === "live" && !entry.error;
    const client = connections.connections[machineId]?.client;
    const connected = client?.connection.state === "connected";
    // Away, and it had nothing to do with tickets when it last answered: there is nothing to miss.
    const nothing = !connected && !!entry?.syncedAt && !entry.automations.some(worksOnTickets) && !entry.pipelines.length && !Object.keys(entry.runs).length;
    if (!current && !nothing) {
      unread.push({ place, why: !connected ? "away" : !client!.hasCapability(AUTOMATIONS_CAPABILITY) ? "old" : entry?.error ? "failed" : "asking", asOf: entry?.syncedAt ?? null });
    }
    // Its first answer has not come: what little was saved names no ticket.
    if (entry) cards.push(...since(computerTickets(place, Object.values(entry.runs).flat(), entry.pipelines), current ? null : entry.syncedAt));
  }
  return cards;
}

function cloud(pipelines: readonly IssuePipeline[], unread: UnreadPlace[]): TicketCard[] {
  const cards: TicketCard[] = [];
  for (const orgId of liveCloudOrgIds(getAccount().status)) {
    const place: TicketPlace = { kind: "cloud", id: orgId };
    const org = orgs[orgId];
    const automations = Object.values(org?.automations ?? {});
    if (!org || (org.readAt === null && !org.failed)) unread.push({ place, why: "asking", asOf: null });
    else if (org.failed || automations.some((each) => each.failed)) unread.push({ place, why: "failed", asOf: Math.min(...[org.readAt, ...automations.filter((each) => each.failed).map((each) => each.readAt)].map((at) => at ?? 0)) || null });
    const known = new Set<string>();
    for (const { row, runs, readAt, failed } of automations) {
      const spend = ticketSpend(row.spend);
      for (const run of runs) {
        if (run.workspaceId) known.add(run.workspaceId);
        const card = cloudTicket(place, run, { spend, session: run.workspaceId && run.sessionId ? cloudSessionKey(orgId, run.workspaceId, run.sessionId) : null });
        if (card) cards.push(...since([card], failed ? readAt : org!.failed ? org!.readAt : null));
      }
    }
    // A ticket somebody started by hand in a workspace has no run on the server: its workspace's Autopilot tells of it.
    for (const pipeline of pipelines) {
      if (pipeline.place?.orgId !== orgId || known.has(pipeline.place.workspaceId)) continue;
      cards.push(...since(computerTickets(place, [], [pipeline]), connectedCloudClient(cloudWorkspaceKey(orgId, pipeline.place.workspaceId)) ? null : pipeline.place.readAt));
    }
  }
  return cards;
}

function publish() {
  if (!stop) return;
  const unread: UnreadPlace[] = [];
  const pipelines = getIssuePipelines();
  const cards = oneCardEach([...computers(pipelines, unread), ...cloud(pipelines, unread)].map(settled));
  const inUse = cards.length > 0 || getAutomationStore().automations.some(worksOnTickets)
    || Object.values(getMachineAutomations().machines).some((entry) => entry.automations.some(worksOnTickets))
    || Object.values(orgs).some((org) => Object.keys(org.automations).length > 0);
  state = { cards, unread, inUse };
  for (const listener of [...listeners]) listener();
}

// ---- this computer ---------------------------------------------------------------

/** The runs of this computer's ticket automations. Afterwards each change of one is announced. */
function readLocal(again = false) {
  const ids = getAutomationStore().automations.filter(worksOnTickets).map(({ id }) => id);
  localRuns = Object.fromEntries(Object.entries(localRuns).filter(([id]) => ids.includes(id)));
  for (const id of ids) {
    if (!again && localRuns[id]) continue;
    localRuns[id] = "asking";
    const done = (how: "read" | "failed") => {
      if (localRuns[id]) localRuns[id] = how;
      publish();
    };
    loadAutomationRuns(id).then(() => done("read"), () => done("failed"));
  }
}

// ---- the cloud ---------------------------------------------------------------------

/** Changes with the person signed in and with privacy mode, back and forth too: an answer asked for before is not theirs. */
let authority = 0;
let observed = "";

function authorityChanged(): boolean {
  const { status } = getAccount();
  const now = JSON.stringify([status.state, status.context?.account ?? null, status.identity?.email ?? null, getDataPrivacy()]);
  if (now === observed) return false;
  observed = now;
  authority += 1;
  return true;
}

function reconcileAccount() {
  if (authorityChanged()) orgs = {};
  const live = liveCloudOrgIds(getAccount().status);
  orgs = Object.fromEntries(Object.entries(orgs).filter(([orgId]) => live.includes(orgId)));
  publish();
  look();
}

/** The server answered that this person may not see it, or that it is gone. */
function refused(error: unknown): boolean {
  const { status, code } = (error && typeof error === "object" ? error : {}) as { status?: unknown; code?: unknown };
  return status === 403 || status === 404 || code === "organization_admin_required" || code === "cloud_workspace_not_found";
}

const mayChange = ({ row, runs, failed }: CloudAutomationTickets) =>
  failed || row.state === "active" || liveTickets(ticketCounts(row.tickets)) > 0 || runs.some((run) => { const ticket = ticketRun(run); return ticket !== null && ticketActive(ticket); });

/** Whether the runs of this automation can have become other than what was read. */
function runsMoved(before: CloudAutomationTickets | undefined, row: CloudAutomationDto, seen: string): boolean {
  if (!before || before.failed || before.seen !== seen || liveTickets(ticketCounts(row.tickets)) > 0) return true;
  return before.runs.some((run) => { const ticket = ticketRun(run); return ticket !== null && ticketActive(ticket); });
}

const asking = new Set<string>();

async function readOrg(orgId: string) {
  const mine = authority;
  const current = () => stop !== null && mine === authority && liveCloudOrgIds(getAccount().status).includes(orgId);
  const key = `${mine}:${orgId}`;
  if (asking.has(key)) return;
  asking.add(key);
  const before = orgs[orgId];
  orgs = { ...orgs, [orgId]: { ...(before ?? { automations: {}, readAt: null, failed: false }), askedAt: Date.now() } };
  try {
    const { schedules } = await api.cloudAutomations(null, cloudOrgArg(orgId));
    if (!current()) return;
    const automations = await Promise.all(schedules.filter((row) => row.githubTrigger?.event === TICKET_EVENT).map(async (row): Promise<CloudAutomationTickets | null> => {
      const known = before?.automations[row.id];
      const seen = JSON.stringify([row.state, row.tickets, row.lastRun, row.spend]);
      if (known && !runsMoved(known, row, seen)) return { ...known, row };
      try {
        const { runs } = await api.cloudAutomation(row.id, cloudOrgArg(orgId));
        return { row, runs, seen, readAt: Date.now(), failed: false };
      } catch (error) {
        // Not theirs to see, or deleted meanwhile: none of it is shown, also not what was read before.
        return refused(error) ? null : { row, runs: known?.runs ?? [], seen: null, readAt: known?.readAt ?? null, failed: true };
      }
    }));
    if (!current()) return;
    orgs = { ...orgs, [orgId]: { ...orgs[orgId]!, automations: Object.fromEntries(automations.flatMap((each) => (each ? [[each.row.id, each]] : []))), readAt: Date.now(), failed: false } };
  } catch (error) {
    if (!current()) return;
    const org = orgs[orgId]!;
    orgs = { ...orgs, [orgId]: refused(error) ? { ...org, automations: {}, readAt: Date.now(), failed: false } : { ...org, failed: true } };
  } finally {
    asking.delete(key);
    if (current()) publish();
  }
}

/** Ask each organization that is due: every half minute while a ticket of it can change, else every few minutes. */
function look() {
  if (document.hidden || !stop) return;
  for (const orgId of liveCloudOrgIds(getAccount().status)) {
    const org = orgs[orgId];
    const every = org && !org.failed && !Object.values(org.automations).some(mayChange) ? QUIET_REFRESH_MS : TICKETS_REFRESH_MS;
    // The timer may come a moment early.
    if (!org || Date.now() - org.askedAt >= every - 1_000) void readOrg(orgId);
  }
}

function tick() {
  if (document.hidden) return;
  if (Object.values(localRuns).includes("failed")) readLocal(true);
  look();
}

// ---- who looks -----------------------------------------------------------------------

function start(): () => void {
  let running = true;
  // Somebody else may have signed in while nobody looked.
  if (authorityChanged()) orgs = {};
  const offs = [
    subscribeAutomationStore(() => { readLocal(); publish(); }),
    subscribeIssuePipelines(publish),
    subscribeMachinePipelines(publish),
    subscribeMachineConnections(publish),
    subscribeAccount(reconcileAccount),
    subscribeDataPrivacy(reconcileAccount),
  ];
  // Runs that changed while the live connection was down were not announced.
  void listen("local_runtime_reattached", () => { if (running) readLocal(true); }).then((off) => (running ? offs.push(off) : off()), () => undefined);
  const timer = setInterval(tick, TICKETS_REFRESH_MS);
  document.addEventListener("visibilitychange", tick);
  return () => {
    running = false;
    clearInterval(timer);
    document.removeEventListener("visibilitychange", tick);
    for (const off of offs) off();
  };
}

/** Hear of changes to the tickets. They are read while at least one listens. */
export function subscribeTickets(listener: () => void): () => void {
  listeners.add(listener);
  if (!stop) {
    stop = start();
    const live = liveCloudOrgIds(getAccount().status);
    orgs = Object.fromEntries(Object.entries(orgs).filter(([orgId]) => live.includes(orgId)));
    readLocal(true);
    publish();
    look();
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size || !stop) return;
    stop();
    stop = null;
  };
}

export function getTickets(): TicketsState {
  return state;
}

export function useTickets(): TicketsState {
  return useSyncExternalStore(subscribeTickets, getTickets, getTickets);
}
