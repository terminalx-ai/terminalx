import { useEffect, useMemo, useState } from "react";
import { AppState } from "react-native";
import type { HostApi } from "./host-api";
import type { StatusQuotasResult } from "./phase4-types";
import { agentLimits, type AgentLimits } from "./usage-limits";

/** The computer reads the limits itself every few minutes; the phone only asks what it last read. */
const EVERY_MS = 60_000;

/**
 * What is left of the agents' limits on the computer `hostId`, which `api` talks to, kept current while `on`. Empty while nothing is known:
 * an older computer does not say, and one without a limit has none to show.
 * The app has one `api` for whichever computer is in use, so what was read is kept with the computer that said it.
 */
export function useAgentLimits(api: HostApi | null, hostId: string | null, on: boolean): AgentLimits[] {
  const [read, setRead] = useState<{ of: string; quotas: StatusQuotasResult } | null>(null);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!on || !api || !hostId || typeof api.hasStatsResources !== "function") return;
    let current = true;
    const ask = async () => {
      if (AppState.currentState !== "active") return;
      try {
        if (!(await api.hasStatsResources())) return;
        const quotas = await api.statusQuotas();
        if (!current) return;
        setRead({ of: hostId, quotas });
        setNow(Date.now());
      } catch {
        // What it last said stays; the next time asks again.
      }
    };
    void ask();
    const timer = setInterval(() => { void ask(); }, EVERY_MS);
    return () => { current = false; clearInterval(timer); };
  }, [api, hostId, on]);
  return useMemo(() => (api && read && read.of === hostId ? agentLimits(read.quotas, now) : []), [api, hostId, now, read]);
}
