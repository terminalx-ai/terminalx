import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { NO_EXTRAS, type HostExtras, type ReadState } from "../data/desk";
import type { HostApi, SessionSummary } from "../data/host-api";

/** Changes on a computer come in bursts: what is shown is read again once they settle. */
const SETTLE_MS = 600;

export interface FactsHost { id: string; api: HostApi | null; connected: boolean; /** Goes up with each new connection. */ epoch: number; sessions: readonly SessionSummary[] }

const ASKING: HostExtras = { bots: null, runs: null, botsState: "asking", runsState: "asking", drives: false };

/** One kind of fact: what the computer said, or what it said last with the word that this is not now. */
async function readKind<T>(offered: boolean, read: () => Promise<T | null>, before: T | null): Promise<{ value: T | null; state: ReadState }> {
  if (!offered) return { value: null, state: "read" };
  try {
    const value = await read();
    return value === null ? { value: before, state: "failed" } : { value, state: "read" };
  } catch {
    return { value: before, state: "failed" };
  }
}

/** What is asked again: with its sessions a computer's bots ask other things, but a run says itself when it changed. */
type What = "all" | "bots";

/**
 * What each connected computer tells beside its sessions: what its bots ask, and its runs. Read on each connection,
 * and again when the computer says that one of them changed; the bots also with its session list. A computer that offers neither is
 * asked for nothing.
 */
export function useDeskFacts(hosts: readonly FactsHost[], on: boolean): { facts: Readonly<Record<string, HostExtras>>; again: () => void } {
  const [facts, setFacts] = useState<Record<string, HostExtras>>({});
  const latest = useRef(new Map<string, number>());
  const reading = useRef(new Map<string, What>());
  const known = useRef(facts);
  useEffect(() => { known.current = facts; }, [facts]);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  const reached = useMemo(() => hosts.filter((host) => on && host.connected && typeof host.api?.features === "function"), [hosts, on]);
  const soon = useRef(new Map<string, { timer: ReturnType<typeof setTimeout>; what: What }>());
  useEffect(() => () => { for (const { timer } of soon.current.values()) clearTimeout(timer); soon.current.clear(); }, []);
  const readSoon = useRef((id: string, api: HostApi, what: What) => {
    const before = soon.current.get(id);
    if (before) clearTimeout(before.timer);
    const both = before?.what === "all" ? "all" : what;
    soon.current.set(id, { what: both, timer: setTimeout(() => { soon.current.delete(id); void read.current(id, api, both); }, SETTLE_MS) });
  });

  const read = useRef(async (id: string, api: HostApi, what: What = "all") => {
    // Runs that are still being read are not dropped for a look at the bots alone.
    if (reading.current.get(id) === "all") what = "all";
    reading.current.set(id, what);
    const ticket = (latest.current.get(id) ?? 0) + 1;
    latest.current.set(id, ticket);
    const before = known.current[id] ?? NO_EXTRAS;
    const features = await api.features().catch(() => null);
    const [drives, bots, runs] = await Promise.all([
      typeof api.canDrive === "function" ? api.canDrive().catch(() => false) : false,
      features ? readKind(features.bots === 1 && typeof api.botsOverview === "function", () => api.botsOverview(), before.bots) : { value: before.bots, state: "failed" as const },
      what === "bots" && before.runsState === "read" ? { value: before.runs, state: "read" as const }
        : features ? readKind(features.swarmOrchestration === 1 && typeof api.runsList === "function", async () => { const { runs: list } = await api.runsList(); return Array.isArray(list) ? list : null; }, before.runs) : { value: before.runs, state: "failed" as const },
    ]);
    if (!mounted.current || latest.current.get(id) !== ticket) return;
    reading.current.delete(id);
    // A bot whose own list could not be read may ask for something all the same.
    const botsState = bots.value?.needsYou.counts.some((count) => count.error) ? "failed" : bots.state;
    const next: HostExtras = { bots: bots.value, botsState, runs: runs.value, runsState: runs.state, drives };
    // The same said again is no news: the whole list would be put in order for it once more.
    setFacts((current) => (JSON.stringify(current[id]) === JSON.stringify(next) ? current : { ...current, [id]: next }));
  });

  // A connection, not each new list, is what is followed: the subscriptions stay while the sessions change.
  const connections = reached.map((host) => `${host.id} ${host.epoch}`).join("\n");
  const byConnection = useRef(reached);
  useEffect(() => { byConnection.current = reached; });
  useEffect(() => {
    const offs = byConnection.current.map(({ id, api }) => {
      const again = () => readSoon.current(id, api!, "all");
      void read.current(id, api!);
      return [api!.onBotsChanged, api!.onRunsChanged, api!.onFeaturesChanged].flatMap((follow) => (typeof follow === "function" ? [follow.call(api, again)] : []));
    });
    return () => { for (const off of offs.flat()) off?.(); };
  }, [connections]);

  // Agents' questions to a bot move with the sessions.
  const lists = useRef(new Map<string, readonly SessionSummary[]>());
  useEffect(() => {
    for (const { id, api, sessions } of reached) {
      const before = lists.current.get(id);
      lists.current.set(id, sessions);
      if (!before || before === sessions || !api) continue;
      readSoon.current(id, api, "bots");
    }
  }, [reached]);

  const again = useCallback(() => { for (const { id, api } of byConnection.current) if (api) void read.current(id, api); }, []);
  const shown = useMemo(() => Object.fromEntries(hosts.map((host) => [host.id, facts[host.id] ?? (typeof host.api?.features === "function" ? ASKING : NO_EXTRAS)])), [facts, hosts]);
  return { facts: shown, again };
}
