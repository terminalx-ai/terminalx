import { useEffect, useMemo, useState } from "react";
import { withRun, withTeam } from "@terminalx/portable/groupProgress";
import { lineTime, progressInput, progressOf, type Progress, type ProgressInput, type ProgressPhase } from "@terminalx/portable/progress";
import type { Transcript } from "@terminalx/portable/transcript";
import { selectPrimarySessionRun } from "@mobile/components/swarm/swarm-format";
import type { SessionTeam } from "@mobile/data/use-session-team";

/**
 * What the standing line of a chat says, from the same rules as the desktop's:
 * the agent's steps, or the whole team or run it leads, and what the
 * session's row knows of its branch. `null` when nothing is known.
 */
export function useChatProgress({ transcript, tabId, phase, branch, team }: {
  transcript: Transcript;
  tabId?: string;
  /** How things stand, where the screen knows. */
  phase: ProgressPhase | undefined;
  branch?: ProgressInput["branch"];
  team?: SessionTeam;
}): Progress | null {
  const ticking = phase === "working" || phase === "waiting";
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    // By the minute while it works, and with the day after that.
    const look = () => setNow((before) => lineTime(before, ticking));
    look();
    const timer = setInterval(look, 60_000);
    return () => clearInterval(timer);
  }, [ticking]);
  return useMemo(() => {
    const own = progressInput(transcript, { working: phase === "working", now, phase });
    if (!own) return null;
    const input = { ...own, branch };
    const found = team ? selectPrimarySessionRun(team.runs) : null;
    const run = found && (!found.lead.tabId || found.lead.tabId === tabId) ? found : null;
    return progressOf(run ? withRun(input, run, transcript.turns) : team?.swarm ? withTeam(input, team.swarm, transcript.turns, tabId) : input);
  }, [transcript, phase, now, branch, team, tabId]);
}
