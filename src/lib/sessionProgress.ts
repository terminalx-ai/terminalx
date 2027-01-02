import { useEffect, useMemo, useState } from "react";
import { withRun, withTeam } from "@terminalx/portable/groupProgress";
import { lineTime, progressInput, progressOf, type Progress } from "@terminalx/portable/progress";
import type { Transcript } from "@/lib/transcript";
import { useExperimentalSettings } from "@/lib/experimentalSettings";
import { useRun } from "@/lib/orchestration";
import { useGoesOnSoon } from "@/lib/sessionAutoResume";
import { useSessionSwarmInfo } from "@/lib/swarmCommand";
import { useLiveSwarmBoard, type SwarmRpcClient } from "@/lib/swarmClient";
import type { SessionEntry, TabEntry } from "@/types/session";

/** Now, for a line on screen: moving on by the minute while `ticking`, and with the day after that. */
function useLineTime(shown: boolean, ticking: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!shown) return;
    const look = () => setNow((before) => lineTime(before, ticking));
    look();
    const timer = setInterval(look, 60_000);
    return () => clearInterval(timer);
  }, [shown, ticking]);
  return now;
}

/**
 * What the standing line of a chat says: its agent's steps, or the whole team
 * or run it leads, and the facts the session's row already holds. `null` when
 * nothing is known.
 */
export function useSessionProgress({ transcript, session, tab, working, local, enabled, client }: {
  transcript: Transcript;
  session: SessionEntry;
  tab: TabEntry;
  working: boolean;
  local: boolean;
  /** Off for a chat that is not on screen, is not running here, or is only being started. */
  enabled: boolean;
  /** The runtime of a session elsewhere, which its team is asked from. */
  client?: SwarmRpcClient | null;
}): Progress | null {
  const remote = useMemo(() => !local && client?.hasCapability("swarm/1") ? { client } : undefined, [client, local]);
  const { swarmId } = useSessionSwarmInfo(enabled && (local || remote) ? session.id : undefined, undefined, remote);
  const { snapshot: team } = useLiveSwarmBoard(enabled ? swarmId : null, "coordinator", remote);
  // Only a run this window has a view of (as in SessionView): nobody could approve what the line asks for otherwise.
  const runsOn = useExperimentalSettings(enabled && local)?.orchestratorRuns === true;
  const found = useRun(session.id, enabled && local && (!!session.bot || runsOn));
  const run = found?.lead && (!found.lead.tabId || found.lead.tabId === tab.id) ? found : null;
  const now = useLineTime(enabled, working || tab.status === "waiting");
  // A chat that was cut off waits, but until it goes on by itself it needs nobody: at work, as its row says.
  const goesOn = useGoesOnSoon(tab.status === "waiting" ? tab.goesOnAt : null);

  return useMemo(() => {
    if (!enabled) return null;
    const own = progressInput(transcript, { working, now, ...(goesOn ? { phase: "working" as const } : tab.status === "waiting" ? { phase: "waiting" as const } : {}) });
    if (!own) return null;
    const input = { ...own, branch: session.rowStatus };
    return progressOf(run ? withRun(input, run, transcript.turns) : team && !team.supersededBy ? withTeam(input, team, transcript.turns, tab.id) : input);
  }, [enabled, transcript, working, now, goesOn, tab.status, tab.id, session.rowStatus, run, team]);
}
