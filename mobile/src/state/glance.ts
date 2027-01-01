import type { GlanceFacts } from "../components/desk/Glance";
import { useGlanceSetting } from "../data/glance-setting";
import { useAgentLimits } from "../data/use-agent-limits";
import { tightestLimit } from "../data/usage-limits";
import { useApp } from "./AppProvider";
import { useHostPool, useInSight, useWatchMachines } from "./fleet";

/** What the top of Sessions says now. `all`: also what is switched off, for the page that switches it. */
export function useGlanceFacts(all = false): GlanceFacts {
  const app = useApp();
  const pool = useHostPool();
  const inSight = useInSight();
  const [setting] = useGlanceSetting();
  const total = app.hosts.length;
  const showsMachines = (all || setting.machines) && total > 1;
  const showsUsage = all || setting.usage;
  useWatchMachines(inSight && showsMachines);
  const here = app.connectionStage === "connected" && app.activeHost ? app.activeHost.id : null;
  const limits = useAgentLimits(here ? app.api : null, here, inSight && showsUsage);
  const connected = app.hosts.filter(({ id }) => id === here || (id !== app.activeHost?.id && pool.hosts[id]?.stage === "connected")).length;
  return {
    machines: showsMachines && connected ? { connected, total } : null,
    limit: showsUsage ? tightestLimit(limits) : null,
  };
}
