import { useCallback, useEffect, useRef, useState } from "react";
import type { HostApi, SanitizedRun, SanitizedSwarmOverview } from "./host-api";

export interface SessionTeam {
  swarm: SanitizedSwarmOverview | null;
  runs: readonly SanitizedRun[];
}

const NONE: SessionTeam = { swarm: null, runs: [] };

/**
 * The team and the runs a session leads, read once for everything on the
 * session's screen that shows them. Stays live via coalesced `swarm.changed`
 * and `runs.changed`.
 */
export function useSessionTeam(api: HostApi, sessionId: string, enabled: boolean): SessionTeam {
  const [team, setTeam] = useState<SessionTeam>(NONE);
  const genRef = useRef(0);

  const load = useCallback(async () => {
    const gen = ++genRef.current;
    if (!enabled) return;
    try {
      const supported = await api.hasSwarmOrchestration();
      if (gen !== genRef.current) return;
      if (!supported) return setTeam(NONE);
      const [swarmRes, runsRes] = await Promise.all([
        api.swarmOverview({ sessionId }).catch(() => ({ swarm: null })),
        api.runsList({ sessionId }).catch(() => ({ runs: [] })),
      ]);
      if (gen === genRef.current) setTeam({ swarm: swarmRes.swarm ?? null, runs: runsRes.runs ?? [] });
    } catch {
      // Quiet failure: the session's chat stays unaffected.
    }
  }, [api, sessionId, enabled]);

  useEffect(() => {
    if (!enabled) {
      setTeam(NONE);
      return;
    }
    void load();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const schedule = () => {
      if (timer !== null) return;
      timer = setTimeout(() => {
        timer = null;
        void load();
      }, 0);
    };
    const offSwarm = typeof api.onSwarmChanged === "function" ? api.onSwarmChanged(schedule) : () => {};
    const offRuns = typeof api.onRunsChanged === "function" ? api.onRunsChanged(schedule) : () => {};
    const offFeatures = typeof api.onFeaturesChanged === "function" ? api.onFeaturesChanged(schedule) : () => {};
    return () => {
      offSwarm();
      offRuns();
      offFeatures();
      if (timer !== null) clearTimeout(timer);
    };
  }, [api, enabled, load]);

  return team;
}
