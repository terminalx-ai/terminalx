import { useCallback, useEffect, useMemo, useState } from "react";
import { ArrowLeft } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { useAutomationStore } from "@/lib/automations";
import { relativeNext } from "@/lib/automationSchedule";
import { WEEKDAYS, clock, dutyAt } from "@/lib/botCalendar";
import { clockOf, dutiesOf, runAt, runOutcome, wakeOf, wakesOn } from "@/lib/botDuties";
import { useBotStore } from "@/lib/bots";
import { showBotsTeam } from "@/lib/botsPage";
import { sessionSpend } from "@/lib/runFamily";
import * as sessionsLib from "@/lib/sessions";
import type { Automation } from "@/types/automations";
import type { Bot } from "@/types/bots";
import type { DutyInput } from "@/types/botDuties";
import { BotAvatar } from "./BotAvatar";
import { BotDuty } from "./BotDuty";
import { BotDutyEditor } from "./BotDutyEditor";
import { useDutyRuns, useDutyState, wakeIcon } from "./BotDuties";
import { DutiesCalendar, DutiesViewSwitch, type DutiesView, type Slot } from "./DutiesCalendar";

/** The view last chosen here, kept while the app runs. */
let lastView: DutiesView = "calendar";

type Screen =
  | { kind: "overview" }
  | { kind: "duty"; bot: Bot; dutyId: string; made?: Automation }
  | { kind: "edit"; bot: Bot; duty: Automation | null; initial: DutyInput | null };

/**
 * The Bots page's duties (PRO-473, design 23.13), reached from its Calendar button: every bot's duties as a week, or
 * as a list. Clicking a duty opens its `BotDuty` detail view (with run logs opening their sessions), and Edit opens
 * `BotDutyEditor`; adding one at a clicked hour opens the editor there.
 */
export function BotsDuties({ onOpenSession }: { onOpenSession?: (sessionId: string) => void } = {}) {
  const store = useBotStore();
  const automations = useAutomationStore();
  const [view, setView] = useState<DutiesView>(lastView);
  const [screen, setScreen] = useState<Screen>({ kind: "overview" });
  // Where a new duty goes while its bot is being chosen.
  const [choosing, setChoosing] = useState<{ slot: Slot } | null>(null);
  const bots = store.bots;

  const openSession = useCallback(
    (sessionId: string) => {
      if (onOpenSession) onOpenSession(sessionId);
      else sessionsLib.selectSession?.(sessionId);
    },
    [onOpenSession],
  );

  const choose = (next: DutiesView) => {
    lastView = next;
    setView(next);
  };
  const add = (bot: Bot | null, slot: Slot) => {
    if (!bot) {
      setChoosing({ slot });
      return;
    }
    setChoosing(null);
    setScreen({ kind: "edit", bot, duty: null, initial: slot ? dutyAt(slot.day, slot.minute, slot.timezone) : null });
  };
  // Clicking an existing duty opens its BotDuty detail view, not the raw editor.
  const open = (bot: Bot, dutyId: string, made?: Automation) => {
    const duty = made ?? automations.automations.find((value) => value.id === dutyId && value.bot?.id === bot.id);
    if (duty) setScreen({ kind: "duty", bot, dutyId: duty.id, made });
  };

  const lead = (
    <>
      <Button variant="ghost" size="sm" className="-ml-2 shrink-0 text-muted-foreground" onClick={() => showBotsTeam(true)} data-testid="bots-duties-back">
        <ArrowLeft /> Bots
      </Button>
      <h1 className="text-sm font-semibold text-foreground">Duties this week</h1>
      <DutiesViewSwitch value={view} onChange={choose} />
    </>
  );

  if (screen.kind === "edit") {
    return (
      <div className="flex min-h-0 flex-1 flex-col" data-testid="bots-duties">
        <DutyEditor
          key={`${screen.bot.id}:${screen.duty?.id ?? "new"}`}
          bot={screen.bot}
          duty={screen.duty}
          initial={screen.initial}
          bots={bots}
          onClose={(saved) => {
            if (saved) open(screen.bot, saved.id, saved);
            else if (screen.duty) setScreen({ kind: "duty", bot: screen.bot, dutyId: screen.duty.id });
            else setScreen({ kind: "overview" });
          }}
        />
      </div>
    );
  }

  if (screen.kind === "duty") {
    return (
      <div className="flex min-h-0 flex-1 flex-col" data-testid="bots-duties">
        <DutyDetail
          key={`${screen.bot.id}:${screen.dutyId}`}
          bot={screen.bot}
          dutyId={screen.dutyId}
          made={screen.made}
          bots={bots}
          onBack={() => setScreen({ kind: "overview" })}
          onEdit={(duty) => setScreen({ kind: "edit", bot: screen.bot, duty, initial: null })}
          onOpenSession={openSession}
          onOpenDuty={(id, duty) => open(screen.bot, id, duty)}
        />
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="bots-duties">
      {choosing && (
        <div role="dialog" aria-label="Which bot" className="flex shrink-0 flex-wrap items-center gap-2 border-b border-hairline bg-veil px-6 py-2 text-xs" data-testid="bots-duties-choose">
          <span className="text-muted-foreground">
            {choosing.slot ? `Add a duty on ${WEEKDAYS[choosing.slot.day]} at ${clock(choosing.slot.minute)} for` : "Add a duty for"}
          </span>
          {bots.map((bot) => (
            <Button key={bot.id} variant="outline" size="xs" onClick={() => add(bot, choosing.slot)} data-testid="bots-duties-choose-bot">
              <BotAvatar roleTemplateId={bot.roleTemplateId} size="xs" /> {bot.name}
            </Button>
          ))}
          <Button variant="ghost" size="xs" onClick={() => setChoosing(null)}>Cancel</Button>
        </div>
      )}
      {view === "calendar" ? (
        <DutiesCalendar bots={bots} lead={lead} onAdd={add} onOpenDuty={open} onOpenSession={openSession} />
      ) : (
        <>
          <div className="flex min-h-[52px] shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-b border-hairline px-6 py-2">
            {lead}
            <Button className="ml-auto" variant="accent" size="sm" onClick={() => add(bots.length === 1 ? bots[0] : null, null)} disabled={!bots.length}>Add a duty</Button>
          </div>
          <AllDuties bots={bots} onOpen={open} />
        </>
      )}
    </div>
  );
}

/** One duty's detail page (`BotDuty`) inside `BotsDuties`, wired to live runs, spend, and session opening. */
function DutyDetail({
  bot,
  dutyId,
  made,
  bots,
  onBack,
  onEdit,
  onOpenSession,
  onOpenDuty,
}: {
  bot: Bot;
  dutyId: string;
  made?: Automation;
  bots: readonly Bot[];
  onBack: () => void;
  onEdit: (duty: Automation) => void;
  onOpenSession: (sessionId: string) => void;
  onOpenDuty: (id: string, duty?: Automation) => void;
}) {
  const automations = useAutomationStore();
  const sessions = sessionsLib.useSessionStore().sessions;
  const listed = automations.automations.find((value) => value.id === dutyId && value.bot?.id === bot.id) ?? null;
  const duty = listed ?? (made?.id === dutyId ? made : null);
  const runs = useDutyRuns(duty ? [duty] : []);
  const stateKey = duty ? `${duty.id}:${duty.modified}:${duty.lastRunAt ?? ""}` : dutyId;
  const { state, reload } = useDutyState(bot.id, stateKey);
  const spent = useCallback(
    (sessionId: string) => sessionSpend(sessions.find((session) => session.id === sessionId)),
    [sessions],
  );
  const leadName = useCallback((id: string) => bots.find((other) => other.id === id)?.name ?? null, [bots]);

  useEffect(() => {
    if (!duty && automations.loaded) onBack();
  }, [duty, automations.loaded, onBack]);

  if (!duty) return null;
  return (
    <BotDuty
      bot={bot}
      bots={bots}
      duty={duty}
      runs={runs[duty.id] ?? []}
      state={state}
      spent={spent}
      leadName={leadName}
      onBack={onBack}
      onEdit={() => onEdit(duty)}
      onOpenSession={onOpenSession}
      onOpenDuty={onOpenDuty}
      onChanged={reload}
    />
  );
}

/** The duty editor, with the bot's home read as its Duties tab reads it, so a new duty's check is placed there too. */
function DutyEditor({
  bot,
  duty,
  initial,
  bots,
  onClose,
}: {
  bot: Bot;
  duty: Automation | null;
  initial: DutyInput | null;
  bots: readonly Bot[];
  onClose: (saved: Automation | null) => void;
}) {
  const { state } = useDutyState(bot.id, duty?.id ?? "new");
  return (
    <BotDutyEditor
      bot={bot}
      bots={bots}
      duty={duty}
      initial={initial ?? undefined}
      home={state?.home ?? duty?.projectPath ?? null}
      onClose={onClose}
    />
  );
}

/** Every bot's duties as one list: the bot, the duty, what wakes it, and how it last went. */
function AllDuties({ bots, onOpen }: { bots: readonly Bot[]; onOpen: (bot: Bot, dutyId: string) => void }) {
  const automations = useAutomationStore();
  const rows = useMemo(() => bots.flatMap((bot) => dutiesOf(automations.automations, bot.id).map((duty) => ({ bot, duty }))), [bots, automations.automations]);
  const runs = useDutyRuns(rows.map(({ duty }) => duty));
  const lead = (id: string) => bots.find((bot) => bot.id === id)?.name ?? null;
  if (!automations.loaded) return <p className="flex items-center gap-2 px-6 py-6 text-xs text-muted-foreground"><ProcessingMark tone="current" decorative className="size-4" /> Reading the duties…</p>;
  if (!rows.length) return <p className="mx-6 mt-6 rounded-lg border border-dashed border-hairline px-4 py-8 text-center text-xs text-muted-foreground">No bot has a duty yet.</p>;
  return (
    <div className="min-h-0 flex-1 overflow-auto px-6 py-4 scrollbar-thin">
      <table className="w-full min-w-[640px] table-fixed border-collapse text-xs" aria-label="Every bot's duties" data-testid="bots-duties-list">
        <thead>
          <tr className="border-b border-hairline text-left text-2xs uppercase tracking-[.06em] text-faint">
            <th scope="col" className="w-[20%] px-2 py-2 font-medium">Bot</th>
            <th scope="col" className="w-[34%] px-2 py-2 font-medium">Duty</th>
            <th scope="col" className="w-[20%] px-2 py-2 font-medium">Wakes on</th>
            <th scope="col" className="w-[26%] px-2 py-2 font-medium">Last result</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(({ bot, duty }) => {
            const last = (runs[duty.id] ?? [])[0] ?? null;
            const WakeIcon = wakeIcon(duty);
            const wakes = wakesOn(duty, lead);
            return (
              <tr key={duty.id} className="group cursor-pointer border-b border-hairline hover:bg-veil" onClick={() => onOpen(bot, duty.id)} data-testid="bots-duties-row">
                <td className="px-2 py-2.5"><span className="flex min-w-0 items-center gap-2"><BotAvatar roleTemplateId={bot.roleTemplateId} size="xs" paused={!!bot.paused} /><span className="truncate">{bot.name}</span></span></td>
                <td className="px-2 py-2.5">
                  <button
                    type="button"
                    className="block max-w-full truncate text-left text-foreground outline-none group-hover:underline focus-visible:ring-2 focus-visible:ring-ring/40"
                    onClick={(event) => {
                      event.stopPropagation();
                      onOpen(bot, duty.id);
                    }}
                  >
                    {duty.name}
                  </button>
                </td>
                <td className="px-2 py-2.5 text-muted-foreground"><span className="block truncate" title={wakes}><WakeIcon className="mr-1.5 inline size-3.5 align-[-2px]" />{wakes}</span></td>
                <td className="px-2 py-2.5">
                  <span className="block truncate text-foreground">{last ? `${runOutcome(last, lead)} · ${clockOf(runAt(last))}` : "Never ran"}</span>
                  <span className="block truncate text-xs text-faint">{duty.enabled ? (bot.paused ? (wakeOf(duty) ? "Paused: events wait" : "Paused with its bot") : wakeOf(duty) ? "Next: on event" : `Next: ${relativeNext(duty.nextRunAt) || "soon"}`) : "Off"}</span>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
