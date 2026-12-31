import { useCallback, useEffect, useMemo, useState } from "react";
import { deskWords, type DeskWords } from "@terminalx/portable/desk";
import type { CatalogSnapshot } from "../cloud/catalog";
import type { HostApi, SessionSummary } from "../data/host-api";
import { buildDesk, deskSources, hostReadState, NO_EXTRAS, type CloudWait, type Desk, type DeskHost } from "../data/desk";
import type { AskPlace } from "../data/use-waiting-asks";
import type { ConnectionStage } from "../transport/connection";
import type { HostPoolSnapshot } from "../transport/host-pool";
import type { ConnectionState } from "./connection-view";
import { useCloudTickets } from "./cloud-tickets";
import { useDeskFacts, type FactsHost } from "./desk-facts";
import { useNow } from "./bots";
import { buildUnifiedDashboard } from "./unified-dashboard";

/** How long a place may take before the page says that it did not answer, instead of still looking. As on the desktop. */
export const ASKED_LONG_ENOUGH_MS = 20_000;

/** The computer in use, as the app holds it. */
export interface DeskForeground { id: string; name: string; api: HostApi; state: ConnectionState; epoch: number; listed: boolean; sessions: readonly SessionSummary[] }

export interface PhoneDesk extends Desk {
  words: DeskWords;
  loading: boolean;
  unread: string[];
  /** The computers that are offline. */
  off: string[];
  /** Another computer of this phone, one that may answer, is not in the count because the phone is on one computer now. */
  others: boolean;
  /** Where to ask a session, and answer it. Null for a computer that is not in reach. */
  placeOf(hostId: string): AskPlace | null;
  /** Ask the computers again for what they tell beside their sessions. */
  again(): void;
}

/** What waits in the cloud, from the list the phone already holds. Somebody who may only watch a VM cannot answer there. */
export function cloudWaits(snapshot: CatalogSnapshot | null): { waits: CloudWait[]; working: number; untold: string[] } {
  if (!snapshot) return { waits: [], working: 0, untold: [] };
  const { items } = buildUnifiedDashboard([], snapshot);
  return {
    // A VM tells when what goes on in it changes, and every 45 s only while a turn runs or an approval waits
    // (`cloud_activity.rs`). An idle one is silent, and the server soon calls what it said last stale: that is still how
    // it stands. One that was at work when it fell silent, or that never told, may have a question nobody heard of.
    untold: items.flatMap(({ title, origin, cloudItem }) => {
      const activity = cloudItem?.item.workspace.runtimeActivity;
      return origin.kind === "cloud" && origin.cloudState.toLowerCase() === "running" && (!activity || activity.reporting === false || (activity.stale && (activity.activeTurns ?? 0) + (activity.pendingApprovals ?? 0) > 0)) ? [title] : [];
    }),
    working: items.filter((item) => item.lane === "working").length,
    waits: items.flatMap((item): CloudWait[] => {
      if (item.lane !== "needs_you" || item.origin.kind !== "cloud") return [];
      const you = item.cloudItem?.item.workspace.you;
      if (you?.role === "viewer" && !you.canApprove) return [];
      return [{ orgId: item.origin.orgId, workspaceId: item.origin.workspaceId, place: `${item.origin.orgName} cloud`, title: item.title, words: item.statusLabel, approval: item.urgency === 0, time: item.time }];
    }),
  };
}

const stageOf = (state: ConnectionState): ConnectionStage => (state === "connected" ? "connected" : state === "connecting" ? "connecting" : "unreachable");

/**
 * The front desk of this phone. With one computer in use the phone holds no connection to the others, so they count
 * as not looked at; under "All machines and cloud" it asks each of them (`HostConnectionPool`).
 */
export function usePhoneDesk({ on, inSight, unified, foreground, pool, apiOf, paired, cloud, cloudApi }: {
  on: boolean;
  /** The page is on the screen. Behind a chat it asks nobody for anything, and stands as it was. */
  inSight: boolean;
  unified: boolean;
  foreground: DeskForeground | null;
  pool: HostPoolSnapshot;
  apiOf(hostId: string): HostApi | null;
  paired: readonly { id: string; name: string; offline: boolean }[];
  /** Null while signed out: then there is no cloud to ask about. */
  cloud: CatalogSnapshot | "asking" | null;
  cloudApi: Parameters<typeof useCloudTickets>[0];
}): PhoneDesk {
  const now = useNow();
  // With one computer in use, what the others do is not on the page, and must not put it in order again.
  const others = unified ? pool : null;
  const places = useMemo(() => {
    const list: (FactsHost & { name: string; state: DeskHost["state"] })[] = [];
    if (foreground) list.push({ id: foreground.id, name: foreground.name, api: foreground.api, connected: foreground.state === "connected", epoch: foreground.epoch, sessions: foreground.sessions, state: hostReadState(stageOf(foreground.state), foreground.listed) });
    for (const id of others?.orderedHostIds ?? []) {
      const entry = others!.hosts[id];
      if (!entry || id === foreground?.id) continue;
      list.push({ id, name: paired.find((machine) => machine.id === id)?.name ?? entry.host.label, api: apiOf(id), connected: entry.stage === "connected", epoch: entry.epoch, sessions: entry.sessions, state: entry.error && !entry.listed ? "failed" : hostReadState(entry.stage, entry.listed) });
    }
    for (const machine of paired) if (!list.some((host) => host.id === machine.id)) list.push({ id: machine.id, name: machine.name, api: null, connected: false, epoch: 0, sessions: [], state: machine.offline ? "off" : "unasked" });
    return list;
  }, [apiOf, foreground, others, paired]);

  const { facts, again: factsAgain } = useDeskFacts(places, on && inSight);
  const hosts = useMemo(() => places.map((host): DeskHost => ({ id: host.id, name: host.name, state: host.state, sessions: host.sessions, extras: facts[host.id] ?? NO_EXTRAS })), [facts, places]);
  const catalog = cloud === "asking" ? null : cloud;
  const vms = useMemo(() => cloudWaits(on ? catalog : null), [catalog, on]);
  const orgIds = useMemo(() => (catalog?.organizations ?? []).map((org) => org.organization.orgId), [catalog]);
  const { orgs, again: ticketsAgain } = useCloudTickets(catalog ? cloudApi : null, orgIds, on && inSight);
  const tickets = useMemo(() => (on ? (catalog?.organizations ?? []).flatMap(({ organization }) => (orgs[organization.orgId]?.tickets ?? []).map((ticket) => ({ ...ticket, place: `${organization.name} cloud` }))) : []), [catalog, on, orgs]);
  const desk = useMemo(() => buildDesk({ hosts: on ? hosts : [], cloud: vms.waits, tickets, cloudWorking: vms.working, now }), [hosts, now, on, tickets, vms]);
  const sources = useMemo(() => deskSources({ hosts, cloud, tickets: orgs, untold: vms.untold }), [cloud, hosts, orgs, vms.untold]);

  const again = useCallback(() => { factsAgain(); ticketsAgain(); }, [factsAgain, ticketsAgain]);

  const asking = JSON.stringify([...new Set(sources.filter((source) => source.state === "asking").map((source) => source.name))]);
  const [slow, setSlow] = useState<string | null>(null);
  useEffect(() => {
    if (!on || asking === "[]") return;
    const timer = setTimeout(() => setSlow(asking), ASKED_LONG_ENOUGH_MS);
    return () => clearTimeout(timer);
  }, [asking, on]);

  const placeOf = useCallback((hostId: string): AskPlace | null => {
    const host = places.find((candidate) => candidate.id === hostId);
    return host?.api ? { api: host.api, hostId, connected: host.connected } : null;
  }, [places]);

  return useMemo(() => {
    const late = new Set<string>(slow === asking ? JSON.parse(slow) as string[] : []);
    const unread = [...new Set(sources.filter((source) => source.state === "failed" || late.has(source.name)).map((source) => source.name))];
    const off = sources.filter((source) => source.state === "off").map((source) => source.name);
    const unasked = sources.filter((source) => source.state === "unasked").map((source) => source.name);
    const loading = sources.some((source) => source.state === "asking" && !late.has(source.name));
    return {
      ...desk, loading, unread, off, placeOf, again,
      others: !unified && paired.some((machine) => machine.id !== foreground?.id && !machine.offline),
      words: deskWords({ needs: desk.things.map((thing) => thing.kind), ready: desk.ready.length, loading, unread, off, unasked }),
    };
  }, [again, asking, desk, foreground?.id, paired, placeOf, slow, sources, unified]);
}
