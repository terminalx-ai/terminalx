import { useFocusEffect } from "expo-router";
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { AppState } from "react-native";
import type { HostApi, SessionSummary } from "../data/host-api";
import { readVitals, type MachineVitals } from "../data/machine-vitals";
import { chatRows, liveStatusCounts } from "../data/session-list";
import type { HostPoolSnapshot } from "../transport/host-pool";
import { useApp, type AppContextValue } from "./AppProvider";
import type { PairedMachine } from "./machines";

/** While the machines are looked at, how often each is asked how it is doing. */
const VITALS_EVERY_MS = 5_000;

export interface FleetMachine {
  machine: PairedMachine;
  /** This phone is connected to it now. */
  connected: boolean;
  /** How many of its agents are at work; null until it has said so on this connection. */
  working: number | null;
  /** How many wait for the person. */
  waiting: number;
  vitals: MachineVitals | null;
}

const EMPTY_POOL: HostPoolSnapshot = { foregroundHostId: null, appState: "active", idle: true, maxSecondaryHosts: 0, hosts: {}, orderedHostIds: [], secondaryCount: 0, revision: 0 };
const emptyPool = () => EMPTY_POOL;
const never = () => () => undefined;

/** The connections to every machine, as they are now. */
export function useHostPool(): HostPoolSnapshot {
  const { hostPool } = useApp();
  return useSyncExternalStore(hostPool ? hostPool.subscribe : never, hostPool ? hostPool.getSnapshot : emptyPool, emptyPool);
}

/** Whether the page is the one in sight: a tab keeps its page mounted behind the others. */
export function useInSight(): boolean {
  const [inSight, setInSight] = useState(false);
  useFocusEffect(useCallback(() => { setInSight(true); return () => setInSight(false); }, []));
  return inSight;
}

/** Keeps a connection to every machine while `on`. */
export function useWatchMachines(on: boolean): void {
  const { watchMachines } = useApp();
  useEffect(() => (on ? watchMachines?.() : undefined), [on, watchMachines]);
}

/** The connection to a machine: the app's own for the one in use, the pool's for another. Null without one. */
export function apiFor(app: Pick<AppContextValue, "activeHost" | "connectionStage" | "api" | "hostPool">, pool: HostPoolSnapshot, hostId: string): HostApi | null {
  if (app.activeHost?.id === hostId) return app.connectionStage === "connected" ? app.api : null;
  return pool.hosts[hostId]?.stage === "connected" ? app.hostPool?.getApi(hostId) ?? null : null;
}

/** What the agents of a machine do, once it has listed them. */
function agentsOf(sessions: readonly SessionSummary[] | null): Pick<FleetMachine, "working" | "waiting"> {
  if (!sessions) return { working: null, waiting: 0 };
  const counts = liveStatusCounts(chatRows([...sessions]));
  return { working: counts.running, waiting: counts.needs_attention };
}

/** "2 agents working", "1 agent needs you", "Idle"; null until the machine has said. */
export function agentsLine({ working, waiting }: Pick<FleetMachine, "working" | "waiting">): string | null {
  const agents = (count: number) => `${count} ${count === 1 ? "agent" : "agents"}`;
  if (working) return `${agents(working)} working`;
  if (waiting) return `${agents(waiting)} ${waiting === 1 ? "needs" : "need"} you`;
  return working === null ? null : "Idle";
}

/** Every paired machine with what it says of itself. While `on`, the phone stays connected to them and asks. */
export function useFleet(paired: readonly PairedMachine[], on: boolean): FleetMachine[] {
  const app = useApp();
  const pool = useHostPool();
  useWatchMachines(on);
  const [vitals, setVitals] = useState<Readonly<Record<string, MachineVitals>>>({});

  const reached = paired.flatMap(({ id }) => (apiFor(app, pool, id) ? [id] : [])).join("\n");
  const { activeHost, api, hostPool } = app;
  const activeId = activeHost?.id ?? null;
  useEffect(() => {
    if (!on || !reached) return;
    let current = true;
    const asking = new Set<string>();
    const ask = () => {
      if (AppState.currentState !== "active") return;
      for (const id of reached.split("\n")) {
        const from = id === activeId ? api : hostPool?.getApi(id);
        // One that is slow to answer is not asked again meanwhile.
        if (!from || asking.has(id)) continue;
        asking.add(id);
        void readVitals(from).then((value) => {
          asking.delete(id);
          if (current && value) setVitals((known) => ({ ...known, [id]: value }));
        });
      }
    };
    ask();
    const timer = setInterval(ask, VITALS_EVERY_MS);
    return () => { current = false; clearInterval(timer); };
  }, [activeId, api, hostPool, on, reached]);

  const { connectionStage, sessions, sessionsRead, loadingSessions } = app;
  return useMemo(() => paired.map((machine) => {
    if (machine.active) {
      const connected = connectionStage === "connected";
      return { machine, connected, ...agentsOf(connected && (sessionsRead ?? !loadingSessions) ? sessions ?? [] : null), vitals: connected ? vitals[machine.id] ?? null : null };
    }
    const entry = pool.hosts[machine.id];
    const connected = entry?.stage === "connected";
    return { machine, connected, ...agentsOf(connected && entry.listed ? entry.sessions : null), vitals: connected ? vitals[machine.id] ?? null : null };
  }), [connectionStage, loadingSessions, paired, pool.hosts, sessions, sessionsRead, vitals]);
}
