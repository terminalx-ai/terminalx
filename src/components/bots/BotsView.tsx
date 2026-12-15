import { useEffect, useMemo, useState } from "react";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { MachineHostError } from "@/components/machines/MachineHostError";
import { ArrowLeft, ArrowLeftRight, Calendar, CircleAlert, FileText, MessageSquare, Moon, Pause, Play, Plus, RotateCw, Settings2, X } from "@/icons";
import { ProcessingMark, WorkingIndicator } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/controls";
import { WithTooltip } from "@/components/ui/tooltip";
import { useAccount } from "@/lib/account";
import { errorMessage } from "@/lib/api";
import { useAutomationStore } from "@/lib/automations";
import { botDoing, botLastActive, useFleetSpend } from "@/lib/botChats";
import { dutiesOf } from "@/lib/botDuties";
import { handoffChains } from "@/lib/botHandoffChains";
import { useAllBotHandoffs } from "@/lib/botHandoffs";
import { needsYouCount, needsYouTrouble, useNeedsYou, useNeedsYouError } from "@/lib/botItems";
import { botMemoryApi, hasRoleDraft, keepRoleDraft } from "@/lib/botMemory";
import { heldLine, usePauseHeld, usePauseHeldError, wasLine } from "@/lib/botPause";
import { pauseAllBots, pauseBot, reloadBots, resumeAllBots, resumeBot, useBotStore } from "@/lib/bots";
import { focusTaken, openBotInspector, showBotsDuties, showBotsHandoffs, showBotsTeam, showHireBot, useBotsPage } from "@/lib/botsPage";
import { cn } from "@/lib/cn";
import { openBot, selectSession, useSessionStore } from "@/lib/sessions";
import { relativeTime } from "@/lib/time";
import type { Automation } from "@/types/automations";
import type { Bot } from "@/types/bots";
import { BotAvatar, RunsOnIcon } from "./BotAvatar";
import { accessLabel, reportsToLabel, statusLine, worksInLabel } from "./botLabels";
import { TeamBriefEditor } from "./BotHandoffs";
import { BotRoleMemory } from "./BotRoleMemory";
import { BotsDuties } from "./BotsDuties";
import { BotsHandoffs } from "./BotsHandoffs";
import { BotsHeader } from "./BotsHeader";
import { BotsPaused, HeldList, dollars } from "./BotsPaused";
import { BotSettingsPage } from "./BotSettingsPage";
import { unreadableText } from "./BotsSidebarSection";
import { FirstBot } from "./FirstBot";
import { HireBot } from "./HireBot";
import { NeedsYouQueue } from "./NeedsYouQueue";
import { usePlaceName } from "./useBotPlace";

/**
 * The Bots view (V2.1 Clean Flat Bots List, SuperDesign 45.04): routes between Hire, Settings, Role & Memory,
 * Duties, Hand-offs, FirstBot (when truly zero bots), and the clean single-column BotsTeam list.
 */
export function BotsView() {
  const page = useBotsPage();
  const store = useBotStore();
  // Opening the Bots page looks for edits made to the bots' role and memory outside the app (PRO-470).
  useEffect(() => {
    Promise.resolve().then(() => botMemoryApi.look()).catch(() => {
      /* each bot's own page looks again, and says what went wrong */
    });
  }, []);
  if (page.page === "hire") return <HireBot initialRoleId={page.roleId} />;
  if (page.page === "settings") return <BotSettingsPage botId={page.botId} />;
  if (page.page === "roleMemory") return <BotRoleMemoryPage botId={page.botId} />;
  if (page.page === "duties") return <BotsDuties onOpenSession={selectSession} />;
  if (page.page === "handoffs") return <BotsHandoffs />;
  if (store.loaded && !store.error && store.bots.length === 0 && store.unreadable === 0) return <FirstBot />;
  return <BotsTeam focus={page.page === "team" && !!page.focus} />;
}

function BotsTeam({ focus }: { focus: boolean }) {
  const store = useBotStore();
  const sessions = useSessionStore().sessions;
  const automations = useAutomationStore().automations;
  const { status: accountStatus } = useAccount();
  const orgs = useMemo(
    () => (accountStatus.state === "signed-in" ? (accountStatus.organizations ?? []) : []),
    [accountStatus],
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [briefOpen, setBriefOpen] = useState(false);

  const bots = store.bots;
  const allPaused = bots.length > 0 && bots.every((bot) => bot.paused);
  const paused = bots.filter((bot) => bot.paused).length;
  // Until the list is read, or when it could not be and nothing was read before, there is no team to count.
  const known = store.loaded && !(store.error && bots.length === 0);
  const team = bots.length + store.unreadable;
  const needs = useNeedsYou();
  const needsError = useNeedsYouError();
  const asking = needsYouCount(needs, null);
  const trouble = needsYouTrouble(needs, needsError, null);
  const fleetSpend = useFleetSpend(bots, sessions);

  const workingCount = useMemo(
    () => bots.filter((bot) => !bot.paused && botDoing(sessions, bot.id)?.state === "working").length,
    [bots, sessions],
  );

  // Close the Team Brief slide-over drawer on Escape.
  useEffect(() => {
    if (!briefOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setBriefOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [briefOpen]);

  const run = (action: () => Promise<unknown>) => {
    setBusy(true);
    action().then(() => setError(null), (cause) => setError(errorMessage(cause))).finally(() => setBusy(false));
  };

  return (
    <div className="relative flex min-h-0 flex-1 flex-col" data-testid="bots-team">
      <BotsHeader
        title={
          allPaused ? (
            <span className="inline-flex items-center gap-2.5">
              Bots
              <span className="inline-flex h-[22px] items-center gap-1.5 rounded-full border border-hairline bg-veil px-2 text-xs font-medium text-muted-foreground" data-testid="bots-all-paused">
                <Pause className="size-[11px]" /> All paused
              </span>
            </span>
          ) : "Bots"
        }
        note={allPaused ? undefined : "AI teammates across your devices and apps."}
        focus={focus}
        onFocused={focusTaken}
      >
        <Button variant="outline" size="sm" onClick={() => setBriefOpen(true)} data-testid="bots-team-brief-open">
          <FileText /> Team Brief
        </Button>
        {/* The week of every bot's duties (PRO-473). */}
        <Button variant="outline" size="sm" disabled={bots.length === 0} onClick={() => showBotsDuties()} data-testid="bots-calendar">
          <Calendar /> Calendar
        </Button>
        <HandoffsButton />
        {!allPaused && (
          <Button variant="outline" size="sm" disabled={busy || bots.length === 0} onClick={() => run(pauseAllBots)} data-testid="bots-pause-all">
            {busy ? <ProcessingMark size="icon" tone="current" decorative /> : <Pause />} Pause all
          </Button>
        )}
        <Button variant={allPaused ? "outline" : "accent"} size="sm" onClick={() => showHireBot()} data-testid="bots-hire">
          <Plus /> New Bot
        </Button>
        {allPaused && (
          <Button variant="accent" size="sm" disabled={busy} onClick={() => run(resumeAllBots)} data-testid="bots-resume-all">
            {busy ? <ProcessingMark size="icon" tone="current" decorative /> : <Play />} Resume all
          </Button>
        )}
      </BotsHeader>

      <div className="min-h-0 flex-1 overflow-y-scroll scrollbar-gutter-stable scrollbar-thin">
        <div className="mx-auto flex w-full max-w-4xl min-w-0 flex-col gap-5 px-6 py-4">
          {!store.loaded && (
            <p role="status" className="flex items-center gap-2 text-xs text-faint" data-testid="bots-reading">
              <ProcessingMark tone="current" decorative className="size-3.5" /> Reading the bots…
            </p>
          )}
          {store.error && (
            <div role="alert" className="flex items-center gap-3 rounded-md bg-destructive/10 px-3 py-2 text-xs text-destructive">
              <span className="min-w-0 flex-1">Couldn't read the bots: {store.error}</span>
              <Button variant="outline" size="sm" onClick={() => void reloadBots()} data-testid="bots-retry">
                <RotateCw /> Retry
              </Button>
            </div>
          )}
          {error && <MachineHostError error={error} onRestarted={() => setError(null)} onFailed={setError} className="rounded-md bg-destructive/10 px-3 py-2" />}
          {store.unreadable > 0 && <p className="rounded-md bg-warning/10 px-3 py-2 text-xs text-warning" data-testid="bots-unreadable">{unreadableText(store.unreadable)}</p>}

          {known && allPaused && (
            <BotsPaused bots={bots} busy={busy} onResumeAll={() => run(resumeAllBots)} onError={setError}>
              <NeedsYouQueue bots={bots} needs={needs} error={needsError} slim />
            </BotsPaused>
          )}

          {known && !allPaused && (
            <>
              <FleetStatusStrip
                team={team}
                active={bots.length - paused}
                working={workingCount}
                paused={paused}
                asking={asking}
                needsError={needsError}
                trouble={trouble}
                unreadable={store.unreadable}
                totalSpend={fleetSpend.total}
              />

              <NeedsYouQueue bots={bots} needs={needs} error={needsError} slim />

              <section aria-labelledby="bots-team-heading">
                <h2 id="bots-team-heading" className="mb-2 text-2xs font-medium uppercase tracking-[.08em] text-faint">Team</h2>
                <div className="flex min-w-0 flex-col gap-2" role="list" aria-label="Team" data-testid="bots-list">
                  {bots.map((bot) => (
                    <BotCard
                      key={bot.id}
                      bot={bot}
                      bots={bots}
                      automations={automations}
                      orgs={orgs}
                      unreadable={store.unreadable}
                      spendToday={fleetSpend.byBot[bot.id] ?? null}
                      asking={needsYouCount(needs, bot.id)}
                      trouble={needsYouTrouble(needs, needsError, bot.id)}
                      onError={setError}
                    />
                  ))}
                </div>
              </section>

              {/* Some bots paused (PRO-474): what their pause holds, as the paused page lists it. */}
              {paused > 0 && <SomePausedHeld bots={bots} />}
            </>
          )}
        </div>
      </div>

      {briefOpen && <TeamBriefDrawer onClose={() => setBriefOpen(false)} />}
    </div>
  );
}

/** Calm single-row Onyx fleet status strip with live team, working, needs-you, and spend metrics. */
function FleetStatusStrip({
  team,
  active,
  working,
  paused,
  asking,
  needsError,
  trouble,
  unreadable,
  totalSpend,
}: {
  team: number;
  active: number;
  working: number;
  paused: number;
  asking: number;
  needsError: string | null;
  trouble: string | null;
  unreadable: number;
  totalSpend: number | null;
}) {
  return (
    <div
      className="flex flex-wrap items-center gap-x-4 gap-y-1.5 rounded-lg border border-hairline bg-card/60 px-3.5 py-2 text-xs text-muted-foreground"
      data-testid="bots-status-strip"
    >
      <span className="font-medium text-foreground">
        {team === 1 ? "1 bot" : `${team} bots`}
      </span>
      {unreadable > 0 && <span className="text-warning">{unreadable} cannot be read by this version</span>}
      <span aria-hidden className="text-hairline-strong">·</span>
      {working > 0 ? (
        <span className="inline-flex items-center gap-1.5 text-info">
          <WorkingIndicator decorative className="size-3 text-current" />
          {working} working
        </span>
      ) : (
        <span>{active} active</span>
      )}
      {paused > 0 && (
        <>
          <span aria-hidden className="text-hairline-strong">·</span>
          <span className="text-muted-foreground">{paused} paused</span>
        </>
      )}
      {(asking > 0 || needsError || trouble) && (
        <>
          <span aria-hidden className="text-hairline-strong">·</span>
          {needsError ? (
            <span className="text-destructive">Needs you unavailable</span>
          ) : (
            <span className="inline-flex items-center gap-1 font-medium text-warning">
              <CircleAlert className="size-3" />
              {trouble ? `${asking}+ needs you` : `${asking} needs you`}
            </span>
          )}
        </>
      )}
      {totalSpend !== null && (
        <span className="ml-auto font-mono text-xs tabular-nums text-muted-foreground" data-testid="bots-fleet-spend">
          {dollars(totalSpend)} today
        </span>
      )}
    </div>
  );
}

/** Right slide-over drawer hosting the shared TeamBriefEditor directly on BotsView. */
function TeamBriefDrawer({ onClose }: { onClose: () => void }) {
  return (
    <>
      <div
        aria-hidden
        onClick={onClose}
        className="fixed inset-0 z-40 bg-black/25 backdrop-blur-[1px]"
        data-testid="bots-team-brief-backdrop"
      />
      <aside
        role="dialog"
        aria-modal="true"
        aria-label="Team brief"
        className="fixed inset-y-0 right-0 z-50 flex w-full max-w-[520px] flex-col border-l border-hairline bg-background shadow-elevated"
        data-testid="bots-team-brief-drawer"
      >
        <div className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-hairline px-5">
          <span className="flex items-center gap-2 text-sm font-semibold text-foreground">
            <FileText className="size-4 text-muted-foreground" /> Team Brief
          </span>
          <Button variant="ghost" size="icon-xs" aria-label="Close team brief" onClick={onClose} data-testid="bots-team-brief-close">
            <X />
          </Button>
        </div>
        <div className="flex min-h-0 flex-1 flex-col">
          <ErrorBoundary label="the team brief">
            <TeamBriefEditor hideHeading />
          </ErrorBoundary>
        </div>
      </aside>
    </>
  );
}

/**
 * The way to the Hand-offs page (PRO-540), beside Calendar, with how many chains are open. The count is left out
 * until the hand-offs are read, and when they cannot be: the page itself says why.
 */
function HandoffsButton() {
  const { list, error } = useAllBotHandoffs();
  const open = list && !error ? handoffChains(list.handoffs).filter((chain) => chain.open).length : 0;
  return (
    <Button variant="outline" size="sm" onClick={() => showBotsHandoffs()} aria-label={open > 0 ? `Hand-offs, ${open} open` : "Hand-offs"} data-testid="bots-handoffs-open">
      <ArrowLeftRight /> Hand-offs
      {open > 0 && <span className="rounded-full bg-warning/15 px-1.5 text-2xs font-medium tabular-nums text-warning" data-testid="bots-handoffs-open-count">{open}</span>}
    </Button>
  );
}

/** One bot's Role and memory, reached directly via `showBotRoleMemory` (PRO-470). */
function BotRoleMemoryPage({ botId }: { botId: string }) {
  const store = useBotStore();
  const bot = store.bots.find((value) => value.id === botId) ?? null;
  const [leaving, setLeaving] = useState(false);
  const back = () => (hasRoleDraft(botId) ? setLeaving(true) : showBotsTeam(true));
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="bot-role-memory-page">
      <BotsHeader title={bot ? `${bot.name} · Role and memory` : "Role and memory"} note={bot?.roleTitle}>
        <Button variant="ghost" size="sm" className="text-muted-foreground" onClick={back} data-testid="bot-role-memory-back">
          <ArrowLeft /> Bots
        </Button>
      </BotsHeader>
      {leaving && (
        <div role="alertdialog" aria-label="Unsaved changes" className="mx-6 mt-3 flex flex-wrap items-center gap-2 rounded-md bg-warning/10 px-3 py-2 text-xs text-warning" data-testid="bot-role-leave">
          <span className="min-w-0 flex-1">The standing instructions have changes that are not saved.</span>
          <Button variant="outline" size="sm" autoFocus onClick={() => setLeaving(false)} data-testid="bot-role-leave-stay">Keep editing</Button>
          <Button variant="ghost" size="sm" onClick={() => { keepRoleDraft(botId, null); showBotsTeam(true); }} data-testid="bot-role-leave-discard">Leave and discard them</Button>
        </div>
      )}
      <div className="min-h-0 flex-1 overflow-y-scroll scrollbar-gutter-stable scrollbar-thin">
        <div className="mx-auto w-full max-w-4xl">
          {bot ? <BotRoleMemory bot={bot} bots={store.bots} unreadable={store.unreadable} /> : (
            <p className="px-6 py-6 text-xs text-faint" role={store.loaded ? "alert" : "status"}>
              {!store.loaded ? "Reading the bots…" : store.error ? `Couldn't read the bots: ${store.error}` : "This bot is no longer on the team."}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}

/** "Held while paused" under the team, while some bots (not all) are paused. */
function SomePausedHeld({ bots }: { bots: Bot[] }) {
  const held = usePauseHeld();
  const error = usePauseHeldError();
  return (
    <section aria-labelledby="bots-held-heading">
      <h2 id="bots-held-heading" className="mb-1.5 text-2xs font-medium uppercase tracking-[.08em] text-faint">Held while paused</h2>
      <HeldList entries={held?.entries ?? []} bots={bots} held={held} error={error} />
    </section>
  );
}

/** Clean single-column Onyx bot card with live status pill, mono metadata, and quick actions. */
function BotCard({
  bot,
  bots,
  automations,
  orgs,
  unreadable,
  spendToday,
  asking,
  trouble,
  onError,
}: {
  bot: Bot;
  bots: Bot[];
  automations: readonly Automation[];
  orgs: readonly { id: string; name: string }[];
  unreadable: number;
  spendToday: number | null;
  asking: number;
  trouble: string | null;
  onError: (error: string | null) => void;
}) {
  const [busy, setBusy] = useState(false);
  const held = usePauseHeld();
  const holding = bot.paused ? heldLine(bot, held) : "";
  const heldCount = bot.paused && held ? held.entries.filter((entry) => entry.botId === bot.id).reduce((sum, entry) => sum + (entry.kind === "skipped" ? entry.count : 1), 0) : 0;
  const sessions = useSessionStore().sessions;
  const doing = bot.paused ? null : botDoing(sessions, bot.id);
  const placeName = usePlaceName(bot.runsOn);
  const botDuties = useMemo(() => dutiesOf(automations, bot.id), [automations, bot.id]);
  const lastActive = useMemo(() => botLastActive(sessions, botDuties, bot.id), [sessions, botDuties, bot.id]);
  const worksIn = worksInLabel(bot.worksIn, orgs);
  const worksInParts = worksIn.split(", ");
  const worksInShort = worksInParts.length > 3 ? `${worksInParts.slice(0, 2).join(", ")} +${worksInParts.length - 2} more` : worksIn;
  const reportsTo = bot.reportsTo !== "owner" ? reportsToLabel(bot.reportsTo, bots, unreadable) : null;

  const toggle = () => {
    setBusy(true);
    (bot.paused ? resumeBot(bot.id) : pauseBot(bot.id))
      .then(() => onError(null), (cause) => onError(errorMessage(cause)))
      .finally(() => setBusy(false));
  };

  return (
    <article
      role="listitem"
      className={cn(
        "group flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2.5 rounded-xl border bg-card px-4 py-3 transition-colors",
        bot.paused ? "border-hairline bg-card/60" : asking > 0 ? "border-warning/35 hover:border-warning/50" : "border-hairline hover:border-hairline-strong",
      )}
      data-testid="bot-card"
      data-bot={bot.id}
      data-paused={bot.paused ? "true" : "false"}
    >
      <div className="flex min-w-0 flex-1 items-start gap-3">
        <button
          type="button"
          onClick={() => openBot(bot.id)}
          aria-label={`Open ${bot.name}`}
          className="mt-0.5 shrink-0 rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
          data-testid="bot-open"
        >
          <BotAvatar roleTemplateId={bot.roleTemplateId} size="md" paused={!!bot.paused} />
        </button>

        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <button
              type="button"
              onClick={() => openBot(bot.id)}
              className="flex min-w-0 items-baseline gap-1.5 rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
            >
              <span className="truncate text-sm font-medium text-foreground group-hover:underline" title={bot.name}>
                {bot.name}
              </span>
              <span aria-hidden className="text-xs text-faint">·</span>
              <span className="truncate text-xs text-muted-foreground" data-testid="bot-role-line">
                {bot.access === "full" ? bot.roleTitle : `${bot.roleTitle} · ${accessLabel(bot.access)}`}
              </span>
            </button>

            <StatusPill bot={bot} doing={doing} asking={asking} trouble={trouble} heldCount={heldCount} />
          </div>

          {bot.paused && holding && holding !== "Nothing held" && (
            <p className="mt-1 truncate text-xs text-faint" title={holding} data-testid="bot-paused-held">
              {holding}
            </p>
          )}

          <div className="mt-1.5 flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1 font-mono text-2xs text-faint" data-testid="bot-meta">
            <span className="inline-flex min-w-0 items-center gap-1 text-muted-foreground">
              <RunsOnIcon runsOn={bot.runsOn} className="size-3 shrink-0" />
              <span className="truncate">{placeName}</span>
            </span>
            <span aria-hidden className="text-hairline-strong">·</span>
            <span className="whitespace-nowrap" data-testid="bot-duties-count">
              {botDuties.length === 1 ? "1 duty" : `${botDuties.length} duties`}
            </span>
            <span aria-hidden className="text-hairline-strong">·</span>
            <span className="truncate" title={worksIn} data-testid="bot-works-in">
              {worksInShort}
            </span>
            {reportsTo && (
              <>
                <span aria-hidden className="text-hairline-strong">·</span>
                <span className="truncate" data-testid="bot-reports-to">
                  reports to {reportsTo}
                </span>
              </>
            )}
            {spendToday !== null && (
              <>
                <span aria-hidden className="text-hairline-strong">·</span>
                <span className="whitespace-nowrap tabular-nums" data-testid="bot-spend-today">
                  {dollars(spendToday)} today
                </span>
              </>
            )}
            {lastActive && (
              <>
                <span aria-hidden className="text-hairline-strong">·</span>
                <span className="whitespace-nowrap" title={lastActive} data-testid="bot-last-active">
                  active {relativeTime(lastActive)}
                </span>
              </>
            )}
          </div>
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-2">
        <Button
          variant="outline"
          size="xs"
          onClick={() => openBot(bot.id)}
          data-testid="bot-open-chat"
        >
          <MessageSquare /> Open chat
        </Button>
        <WithTooltip label={`Set up ${bot.name}`}>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={`Set up ${bot.name}`}
            onClick={() => openBotInspector(bot.id, "setup")}
            data-testid="bot-setup-open"
          >
            <Settings2 />
          </Button>
        </WithTooltip>
        <WithTooltip label={bot.paused ? `Resume ${bot.name}` : `Pause ${bot.name}`}>
          <span className="inline-flex items-center">
            <Switch
              size="sm"
              checked={!bot.paused}
              disabled={busy}
              onCheckedChange={toggle}
              aria-label={bot.paused ? `Resume ${bot.name}` : `Pause ${bot.name}`}
              data-testid="bot-pause-toggle"
            />
          </span>
        </WithTooltip>
      </div>
    </article>
  );
}

/**
 * Canonical 5-state Onyx status pill:
 * - Needs you / waiting = warning amber
 * - Working = info blue + WorkingIndicator
 * - Failed / error = destructive red
 * - Paused = muted
 * - Quiet = faint
 */
function StatusPill({
  bot,
  doing,
  asking,
  trouble,
  heldCount,
}: {
  bot: Bot;
  doing: ReturnType<typeof botDoing>;
  asking: number;
  trouble: string | null;
  heldCount: number;
}) {
  if (bot.paused) {
    const label = bot.resumeRequest
      ? statusLine(bot, null)
      : heldCount > 0
        ? `Paused · ${heldCount} held`
        : wasLine(bot);
    return (
      <span
        className="inline-flex max-w-[280px] items-center gap-1 rounded-full border border-hairline bg-veil px-2 py-0.5 text-2xs font-medium text-muted-foreground"
        title={label}
        data-testid="bot-doing-now"
        data-doing="paused"
      >
        <Pause className="size-3 shrink-0" />
        <span className="truncate">{label}</span>
      </span>
    );
  }

  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      {doing?.state === "working" ? (
        <span
          className="inline-flex max-w-[300px] items-center gap-1.5 rounded-full border border-info/30 bg-info/15 px-2 py-0.5 text-2xs font-medium text-info"
          title={statusLine(bot, doing)}
          data-testid="bot-doing-now"
          data-doing="working"
        >
          <WorkingIndicator decorative className="size-3 text-current" />
          <span className="truncate">{statusLine(bot, doing)}</span>
        </span>
      ) : doing?.state === "waiting" ? (
        <span
          className="inline-flex max-w-[300px] items-center gap-1 rounded-full border border-warning/30 bg-warning/15 px-2 py-0.5 text-2xs font-medium text-warning"
          title={statusLine(bot, doing)}
          data-testid="bot-doing-now"
          data-doing="waiting"
        >
          <CircleAlert className="size-3 shrink-0" />
          <span className="truncate">{statusLine(bot, doing)}</span>
        </span>
      ) : asking > 0 ? (
        <span
          className="inline-flex items-center gap-1 rounded-full border border-warning/30 bg-warning/15 px-2 py-0.5 text-2xs font-medium text-warning"
          data-testid="bot-doing-now"
          data-doing="waiting"
        >
          <CircleAlert className="size-3 shrink-0" />
          <span>Needs you · {asking}</span>
        </span>
      ) : (
        <span
          className="inline-flex items-center gap-1 text-2xs text-faint"
          data-testid="bot-doing-now"
          data-doing="quiet"
        >
          <Moon className="size-3 shrink-0" />
          <span>Quiet</span>
        </span>
      )}

      {asking > 0 && doing?.state === "working" && (
        <span
          className="inline-flex items-center gap-1 rounded-full border border-warning/30 bg-warning/15 px-2 py-0.5 text-2xs font-medium tabular-nums text-warning"
          data-testid="bot-needs-you"
        >
          <CircleAlert className="size-3 shrink-0" />
          {asking} needs you
        </span>
      )}

      {trouble && (
        <span
          className="inline-flex items-center gap-1 rounded-full border border-destructive/30 bg-destructive/15 px-2 py-0.5 text-2xs font-medium text-destructive"
          title={`Couldn't read: ${trouble}`}
          aria-label="Couldn't read what needs you"
          data-testid="bot-needs-you"
        >
          Failed to read
        </span>
      )}
    </span>
  );
}
