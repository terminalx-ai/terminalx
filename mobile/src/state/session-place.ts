import { useCallback, useEffect, useRef, useState } from "react";
import type { HostApi, NewSessionOptions } from "../data/host-api";
import { suggestMachine } from "../data/machine-suggestion";
import { readVitals, type MachineVitals } from "../data/machine-vitals";
import type { StoredHost } from "../store/hosts";
import { useApp } from "./AppProvider";
import { apiFor, useFleet, useHostPool, type FleetMachine } from "./fleet";
import { useMachines } from "./useMachines";

/** How long the suggestion waits for the machines that have not answered yet. */
const SUGGEST_WITHIN_MS = 3_000;

export interface SessionPlace {
  /** The machines to choose from; empty where there is only one. */
  machines: FleetMachine[];
  hostId: string | null;
  host: StoredHost | null;
  api: HostApi;
  connected: boolean;
  /** The machine suggested, once that is known. */
  suggestedId: string | null;
  choose(hostId: string): void;
  /** The person set something themselves: the form is not moved to another machine under them anymore. */
  settle(): void;
}

interface Answer { options: NewSessionOptions | null; vitals: MachineVitals | null }

/**
 * Where a new session starts. It opens on the machine in use; the others are asked what they have and how busy they
 * are, and once the one with the most free is known the form moves there, unless the person has chosen by then. The
 * phone talks to that machine over its own connection and switches to it only when the session starts.
 */
export function useSessionPlace(): SessionPlace {
  const app = useApp();
  const pool = useHostPool();
  const { paired } = useMachines();
  const several = paired.length > 1;
  const fleet = useFleet(paired, several);
  const activeId = app.activeHost?.id ?? null;

  const [chosen, setChosen] = useState<string | null>(null);
  const [suggestedId, setSuggestedId] = useState<string | null>(null);
  const settled = useRef(false);
  const decided = useRef(false);
  const settle = useCallback(() => { settled.current = true; }, []);
  const choose = useCallback((hostId: string) => { settled.current = true; setChosen(hostId); }, []);

  const [answers, setAnswers] = useState<Readonly<Record<string, Answer>>>({});
  const asked = useRef(new Set<string>());
  useEffect(() => {
    if (!several) return;
    for (const { machine, connected } of fleet) {
      const api = connected && !asked.current.has(machine.id) ? apiFor(app, pool, machine.id) : null;
      if (!api) continue;
      asked.current.add(machine.id);
      void Promise.all([api.newSessionOptions().catch(() => null), readVitals(api)]).then(([options, vitals]) => setAnswers((known) => ({ ...known, [machine.id]: { options, vitals } })));
    }
  }, [app, fleet, pool, several]);

  const [waited, setWaited] = useState(false);
  useEffect(() => {
    if (!several) return;
    const timer = setTimeout(() => setWaited(true), SUGGEST_WITHIN_MS);
    return () => clearTimeout(timer);
  }, [several]);
  useEffect(() => {
    if (!several || decided.current) return;
    // One known to be away is not waited for.
    const heard = fleet.every(({ machine }) => machine.connectBlocked !== null || machine.tone === "offline" || machine.id in answers);
    if (!(heard || waited) || !Object.keys(answers).length) return;
    decided.current = true;
    const suggestion = suggestMachine(fleet.flatMap(({ machine, connected, working }) => {
      const answer = connected ? answers[machine.id] : undefined;
      return answer ? [{ id: machine.id, name: machine.name, inUse: machine.active, transport: pool.hosts[machine.id]?.transport ?? null, options: answer.options, vitals: answer.vitals, working: working ?? 0 }] : [];
    }), Date.now());
    setSuggestedId(suggestion);
    if (suggestion && !settled.current) setChosen(suggestion);
  }, [answers, fleet, pool.hosts, several, waited]);

  const hostId = chosen && paired.some(({ id }) => id === chosen) ? chosen : activeId;
  const elsewhere = hostId !== null && hostId !== activeId;
  // The last connection to a machine is kept while it comes back, so that the form does not read all of it anew.
  const api = elsewhere ? app.hostPool?.getApi(hostId) ?? app.api : app.api;
  return {
    machines: several ? fleet : [],
    hostId,
    host: paired.find(({ id }) => id === hostId)?.host ?? app.activeHost ?? null,
    api,
    connected: elsewhere ? pool.hosts[hostId]?.stage === "connected" : app.connectionStage === "connected",
    suggestedId,
    choose,
    settle,
  };
}
