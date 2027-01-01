import { useEffect, useMemo, useState } from "react";
import { AppState } from "react-native";
import type { HostApi } from "./host-api";
import type { StatusQuotasResult } from "./phase4-types";
import { agentLimits, type AgentLimits } from "./usage-limits";

/** The computer reads the limits itself every few minutes; the phone only asks what it last read. */
const EVERY_MS = 60_000;

/**
 * What is left of the agents' limits on the computer of `api`, kept current while `on`. Empty while nothing is known:
 * an older computer does not say, and one without a limit has none to show.
 */
export function useAgentLimits(api: HostApi | null, on: boolean): AgentLimits[] {
  const [read, setRead] = useState<{ of: HostApi; quotas: StatusQuotasResult } | null>(null);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!on || !api || typeof api.hasStatsResources !== "function") return;
    let current = true;
    const ask = async () => {
      if (AppState.currentState !== "active") return;
      try {
        if (!(await api.hasStatsResources())) return;
        const quotas = await api.statusQuotas();
        if (!current) return;
        setRead({ of: api, quotas });
        setNow(Date.now());
      } catch {
        // What it last said stays; the next time asks again.
      }
    };
    void ask();
    const timer = setInterval(() => { void ask(); }, EVERY_MS);
    return () => { current = false; clearInterval(timer); };
  }, [api, on]);
  return useMemo(() => (api && read?.of === api ? agentLimits(read.quotas, now) : []), [api, now, read]);
}
