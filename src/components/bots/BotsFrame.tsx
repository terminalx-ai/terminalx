import { useMemo, type ReactNode } from "react";
import { Pause, Play, Plus } from "@/icons";
import { Button } from "@/components/ui/button";
import { Segmented } from "@/components/ui/controls";
import { PageHeader } from "@/components/ui/page";
import { WithTooltip } from "@/components/ui/tooltip";
import { handoffChains } from "@/lib/botHandoffChains";
import { useAllBotHandoffs } from "@/lib/botHandoffs";
import { openFixCount, useBotFixes } from "@/lib/botFixes";
import { focusTaken, openNewBotModal, showBotsDuties, showBotsFixes, showBotsHandoffs, showBotsTeam, showTeamBrief } from "@/lib/botsPage";
import { bindingText, useKeymap } from "@/lib/shortcuts";

/** The five ways to look at the team. They are one page: its name, its button and its switch stay where they are. */
export type BotsTab = "team" | "duties" | "handoffs" | "fixes" | "brief";

const OPEN: Record<BotsTab, () => void> = {
  team: () => showBotsTeam(),
  duties: showBotsDuties,
  handoffs: () => showBotsHandoffs(),
  fixes: showBotsFixes,
  brief: showTeamBrief,
};

export interface FleetControls {
  allPaused: boolean;
  /** Pausing or resuming all is under way. */
  busy: boolean;
  onPauseAll: () => void;
  onResumeAll: () => void;
}

/** The top of the Bots page, over whichever of its four views shows. */
export function BotsFrame({ tab, lead, focus = false, fleet, children }: {
  tab: BotsTab;
  /** How the team stands, in a few words; left out while that is not known. */
  lead?: ReactNode;
  focus?: boolean;
  fleet: FleetControls | null;
  children: ReactNode;
}) {
  const { list, error } = useAllBotHandoffs();
  const { list: fixesList, error: fixesError } = useBotFixes();
  // Left out until read, and when reading failed: the view itself says why.
  const open = useMemo(
    () => (list && !error ? handoffChains(list.handoffs).filter((chain) => chain.open).length : 0),
    [list, error],
  );
  const openFixes = useMemo(
    () => (fixesList && !fixesError ? openFixCount(fixesList.fixes) : 0),
    [fixesList, fixesError],
  );
  const pauseKeys = useKeymap()["app.pauseAllBots"] ?? [];
  const label = (id: BotsTab, text: string, count = 0) => (
    <span data-testid={`bots-tab-${id}`}>
      {text}
      {count > 0 && <span className="ms-1.5 text-faint tabular-nums" data-testid={`bots-${id}-open-count`}>{count}</span>}
    </span>
  );
  return (
    <div className="@container/page flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="shrink-0 px-4 pt-5 pb-4 @min-[640px]/page:px-8 @min-[640px]/page:pt-7" data-testid="bots-header">
        <PageHeader
          title="Bots"
          lead={lead}
          focus={focus}
          onFocused={focusTaken}
          actions={
            <>
              {fleet && !fleet.allPaused && (
                <WithTooltip label={`Nothing runs by itself until you resume${pauseKeys.length > 0 ? ` (${bindingText(pauseKeys[0])})` : ""}`}>
                  <Button variant="ghost" busy={fleet.busy} onClick={fleet.onPauseAll} data-testid="bots-pause-all"><Pause /> Pause all</Button>
                </WithTooltip>
              )}
              <Button variant={fleet?.allPaused ? "secondary" : "accent"} onClick={() => openNewBotModal()} data-testid="bots-hire"><Plus /> New bot</Button>
              {fleet?.allPaused && (
                <Button variant="accent" busy={fleet.busy} onClick={fleet.onResumeAll} data-testid="bots-resume-all"><Play /> Resume all</Button>
              )}
            </>
          }
        >
          <div className="-m-1 min-w-0 overflow-x-auto p-1 scrollbar-none">
            <Segmented<BotsTab>
              packed
              aria-label="Look at the team by"
              value={tab}
              onChange={(next) => OPEN[next]()}
              options={[
                { value: "team", label: label("team", "Team") },
                { value: "duties", label: label("duties", "Duties") },
                { value: "handoffs", label: label("handoffs", "Hand-offs", open), "aria-label": open > 0 ? `Hand-offs, ${open} open` : "Hand-offs" },
                { value: "fixes", label: label("fixes", "Fixes", openFixes), "aria-label": openFixes > 0 ? `Fixes, ${openFixes} open` : "Fixes" },
                { value: "brief", label: label("brief", "Team brief") },
              ]}
            />
          </div>
        </PageHeader>
      </div>
      {children}
    </div>
  );
}
