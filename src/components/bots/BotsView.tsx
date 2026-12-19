import { useEffect, useMemo, useState } from "react";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { MachineHostError } from "@/components/machines/MachineHostError";
import { Activity, ArrowLeft, ArrowLeftRight, ArrowRight, Calendar, CalendarClock, CircleAlert, FileText, MessageSquare, Moon, Pause, Play, Plus, RotateCw, Search, Settings2, Users, Wallet, X } from "@/icons";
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
import { loadBotTemplates, pauseAllBots, pauseBot, reloadBots, resumeAllBots, resumeBot, useBotStore } from "@/lib/bots";
import { closeNewBotModal, focusTaken, hasGlobalNewBotModalHost, openBotInspector, openNewBotModal, showBotRoleMemory, showBotsDuties, showBotsHandoffs, showBotsTeam, showHireBot, useBotsPage, useNewBotModal } from "@/lib/botsPage";
import { cn } from "@/lib/cn";
import { openBot, selectSession, useSessionStore } from "@/lib/sessions";
import { relativeTime } from "@/lib/time";
import type { Automation } from "@/types/automations";
import type { Bot, BotRoleTemplate } from "@/types/bots";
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
import { NewBotModal } from "./NewBotModal";
import { usePlaceName } from "./useBotPlace";

/**
 * The Bots view (V2.1 Clean Flat Bots List, SuperDesign 45.04): routes between Hire, Settings, Role & Memory,
 * Duties, Hand-offs, FirstBot (when truly zero bots), and the clean single-column BotsTeam list.
 */
export function BotsView() {
  const page = useBotsPage();
  const store = useBotStore();
  const modal = useNewBotModal();
  // Opening the Bots page looks for edits made to the bots' role and memory outside the app (PRO-470).
  useEffect(() => {
    Promise.resolve().then(() => botMemoryApi.look()).catch(() => {
      /* each bot's own page looks again, and says what went wrong */
    });
  }, []);
  const content =
    page.page === "hire" ? <HireBot initialRoleId={page.roleId} />
      : page.page === "settings" ? <BotSettingsPage botId={page.botId} />
      : page.page === "roleMemory" ? <BotRoleMemoryPage botId={page.botId} />
      : page.page === "duties" ? <BotsDuties onOpenSession={selectSession} />
      : page.page === "handoffs" ? <BotsHandoffs />
      : store.loaded && !store.error && store.bots.length === 0 && store.unreadable === 0 ? <FirstBot />
      : <BotsTeam focus={page.page === "team" && !!page.focus} />;
  return (
    <>
      {content}
      {!hasGlobalNewBotModalHost() && (
        <NewBotModal
          open={modal.open}
          initialRoleId={modal.roleId}
          onClose={closeNewBotModal}
          onOpenTemplatesPage={(roleId) => showHireBot(roleId ?? null)}
        />
      )}
    </>
  );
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
  const [statusFilter, setStatusFilter] = useState<"all" | "active" | "paused">("all");
  const [query, setQuery] = useState("");
  const [templates, setTemplates] = useState<BotRoleTemplate[] | null>(store.templates);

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

  useEffect(() => {
    if (store.templates) {
      setTemplates(store.templates);
      return;
    }
    if (!known || allPaused) return;
    let live = true;
    loadBotTemplates().then((list) => { if (live) setTemplates(list); }, () => {});
    return () => { live = false; };
  }, [store.templates, known, allPaused]);

  const workingCount = useMemo(
    () => bots.filter((bot) => !bot.paused && botDoing(sessions, bot.id)?.state === "working").length,
    [bots, sessions],
  );

  const filteredBots = useMemo(() => {
    const q = query.trim().toLowerCase();
    return bots.filter((bot) => {
      if (statusFilter === "active" && bot.paused) return false;
      if (statusFilter === "paused" && !bot.paused) return false;
      if (!q) return true;
      return `${bot.name} ${bot.roleTitle} ${bot.slug}`.toLowerCase().includes(q);
    });
  }, [bots, statusFilter, query]);

  const suggestedRoles = useMemo(() => {
    if (!templates?.length) return [];
    const hired = new Set(bots.map((bot) => bot.roleTemplateId));
    return templates.filter((template) => !hired.has(template.id)).slice(0, 3);
  }, [templates, bots]);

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
        <Button variant="outline" size="sm" className="rounded-full px-3" onClick={() => setBriefOpen(true)} data-testid="bots-team-brief-open">
          <FileText /> Team Brief
        </Button>
        {/* The week of every bot's duties (PRO-473). */}
        <Button variant="outline" size="sm" className="rounded-full px-3" disabled={bots.length === 0} onClick={() => showBotsDuties()} data-testid="bots-calendar">
          <Calendar /> Calendar
        </Button>
        <HandoffsButton />
        {!allPaused && (
          <Button variant="outline" size="sm" className="rounded-full px-3" disabled={busy || bots.length === 0} onClick={() => run(pauseAllBots)} data-testid="bots-pause-all">
            {busy ? <ProcessingMark size="icon" tone="current" decorative /> : <Pause />} Pause all
          </Button>
        )}
        <Button variant={allPaused ? "outline" : "accent"} size="sm" className="rounded-full px-3.5" onClick={() => openNewBotModal()} data-testid="bots-hire">
          <Plus /> New Bot
        </Button>
        {allPaused && (
          <Button variant="accent" size="sm" className="rounded-full px-3.5" disabled={busy} onClick={() => run(resumeAllBots)} data-testid="bots-resume-all">
            {busy ? <ProcessingMark size="icon" tone="current" decorative /> : <Play />} Resume all
          </Button>
        )}
      </BotsHeader>

      <div className="min-h-0 flex-1 overflow-y-scroll scrollbar-gutter-stable scrollbar-thin">
        <div className="mx-auto flex w-full max-w-5xl min-w-0 flex-col gap-6 px-6 py-6">
          {!store.loaded && (
            <p role="status" className="flex items-center gap-2 text-xs text-muted-foreground" data-testid="bots-reading">
              <ProcessingMark tone="current" decorative className="size-3.5" /> Reading the bots…
            </p>
          )}
          {store.error && (
            <div role="alert" className="flex items-center gap-3 rounded-xl border border-destructive/30 bg-destructive/10 px-4 py-3 text-xs text-destructive">
              <span className="min-w-0 flex-1">Couldn't read the bots: {store.error}</span>
              <Button variant="outline" size="sm" className="rounded-full" onClick={() => void reloadBots()} data-testid="bots-retry">
                <RotateCw /> Retry
              </Button>
            </div>
          )}
          {error && <MachineHostError error={error} onRestarted={() => setError(null)} onFailed={setError} className="rounded-xl bg-destructive/10 px-4 py-3" />}
          {store.unreadable > 0 && <p className="rounded-xl border border-warning/30 bg-warning/10 px-4 py-3 text-xs text-warning" data-testid="bots-unreadable">{unreadableText(store.unreadable)}</p>}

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

              <section aria-labelledby="bots-team-heading" className="flex min-w-0 flex-col gap-3">
                <div className="flex flex-wrap items-center justify-between gap-2.5">
                  <div className="flex items-center gap-2">
                    <h2 id="bots-team-heading" className="text-xs font-semibold uppercase tracking-[.08em] text-muted-foreground">Team</h2>
                    <span className="inline-flex h-5 items-center rounded-full border border-hairline bg-well px-2 font-mono text-2xs tabular-nums text-muted-foreground">
                      {bots.length}
                    </span>
                  </div>
                  {bots.length > 1 && (
                    <div className="flex flex-wrap items-center gap-2">
                      <div className="inline-flex h-8 items-center rounded-full border border-hairline bg-well p-0.5 text-xs" role="group" aria-label="Filter bots by status">
                        {(["all", "active", "paused"] as const).map((mode) => (
                          <button
                            key={mode}
                            type="button"
                            onClick={() => setStatusFilter(mode)}
                            aria-pressed={statusFilter === mode}
                            className={cn(
                              "inline-flex h-full items-center rounded-full px-3 text-xs font-medium capitalize transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
                              statusFilter === mode
                                ? "bg-selected text-foreground shadow-[inset_0_0_0_0.5px_var(--border)]"
                                : "text-muted-foreground hover:text-foreground",
                            )}
                          >
                            {mode}
                          </button>
                        ))}
                      </div>
                      <label className="relative flex h-8 w-48 min-w-0 items-center rounded-full border border-hairline bg-well px-3 transition-colors focus-within:border-ring/50 focus-within:ring-2 focus-within:ring-ring/20">
                        <Search className="mr-2 size-3.5 shrink-0 text-faint" />
                        <input
                          value={query}
                          onChange={(event) => setQuery(event.target.value)}
                          placeholder="Filter bots…"
                          aria-label="Filter bots"
                          spellCheck={false}
                          className="min-w-0 flex-1 bg-transparent text-xs text-foreground outline-none placeholder:text-faint"
                        />
                        {query && (
                          <button
                            type="button"
                            aria-label="Clear filter"
                            onClick={() => setQuery("")}
                            className="ml-1 inline-flex size-4 items-center justify-center rounded-full text-faint hover:text-foreground"
                          >
                            <X className="size-3" />
                          </button>
                        )}
                      </label>
                    </div>
                  )}
                </div>

                {filteredBots.length === 0 ? (
                  <div className="flex flex-col items-center justify-center gap-2 rounded-2xl border border-hairline bg-card/50 px-6 py-10 text-center">
                    <p className="text-sm font-medium text-foreground">No bots match this filter</p>
                    <p className="text-xs text-muted-foreground">Try clearing your search or switching back to All.</p>
                    <Button variant="outline" size="sm" className="mt-1 rounded-full" onClick={() => { setStatusFilter("all"); setQuery(""); }}>
                      Show all bots
                    </Button>
                  </div>
                ) : (
                  <div className="flex min-w-0 flex-col gap-2.5" role="list" aria-label="Team" data-testid="bots-list">
                    {filteredBots.map((bot) => (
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
                )}
              </section>

              {/* Some bots paused (PRO-474): what their pause holds, as the paused page lists it. */}
              {paused > 0 && <SomePausedHeld bots={bots} />}

              {suggestedRoles.length > 0 && (
                <section aria-labelledby="bots-suggested-roles-heading" className="flex min-w-0 flex-col gap-3 pt-1">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="min-w-0">
                      <h2 id="bots-suggested-roles-heading" className="text-xs font-semibold uppercase tracking-[.08em] text-muted-foreground">
                        Expand your team
                      </h2>
                      <p className="mt-0.5 text-xs text-faint">
                        Add another specialist role with pre-configured standing instructions and duties.
                      </p>
                    </div>
                    <Button variant="ghost" size="sm" className="rounded-full text-xs text-muted-foreground hover:text-foreground" onClick={() => showHireBot()}>
                      Browse all roles <ArrowRight className="size-3.5" />
                    </Button>
                  </div>
                  <div className="grid grid-cols-1 gap-3 @2xl/editor-host:grid-cols-3">
                    {suggestedRoles.map((template) => {
                      const restricted = template.recommendedAccess && template.recommendedAccess !== "full" ? template.recommendedAccess : null;
                      return (
                        <div
                          key={template.id}
                          className="group flex min-w-0 flex-col rounded-2xl border border-hairline bg-card/55 p-4 transition-all hover:border-hairline-strong hover:bg-card/90"
                        >
                          <div className="flex min-w-0 items-start gap-3">
                            <BotAvatar roleTemplateId={template.id} size="sm" />
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="truncate text-sm font-medium text-foreground">{template.title}</span>
                                {restricted && (
                                  <span className="shrink-0 rounded-full border border-hairline bg-well px-1.5 py-px text-2xs text-muted-foreground">
                                    {restricted === "readReport" ? "Read & report" : accessLabel(restricted)}
                                  </span>
                                )}
                              </div>
                              <p className="mt-0.5 text-2xs text-faint">
                                {template.duties.length === 1 ? "1 built-in duty" : `${template.duties.length} built-in duties`}
                              </p>
                            </div>
                          </div>
                          <p className="mt-3 line-clamp-2 text-xs leading-relaxed text-muted-foreground">
                            {template.description}
                          </p>
                          <div className="mt-auto pt-4">
                            <Button
                              variant="outline"
                              size="sm"
                              className="w-full rounded-full"
                              onClick={() => openNewBotModal(template.id)}
                            >
                              <Plus /> Configure {template.title}
                            </Button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </section>
              )}
            </>
          )}
        </div>
      </div>

      {briefOpen && <TeamBriefDrawer onClose={() => setBriefOpen(false)} />}
    </div>
  );
}

/** Calm Onyx 4-card fleet overview with live team, activity, needs-you, and spend metrics. */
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
      className="grid grid-cols-2 gap-3 @2xl/editor-host:grid-cols-4"
      data-testid="bots-status-strip"
    >
      <div className="flex min-w-0 flex-col gap-1.5 rounded-2xl border border-hairline bg-card/65 px-4 py-3.5">
        <span className="inline-flex items-center gap-1.5 text-2xs font-medium uppercase tracking-[.06em] text-faint">
          <Users className="size-3.5 text-muted-foreground" /> Team
        </span>
        <span className="truncate text-lg font-semibold tracking-tight text-foreground tabular-nums">
          {team === 1 ? "1 bot" : `${team} bots`}
        </span>
        <span className="flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
          <span>{active} active</span>
          {paused > 0 && (
            <>
              <span aria-hidden className="text-hairline-strong">·</span>
              <span>{paused} paused</span>
            </>
          )}
          {unreadable > 0 && (
            <span className="text-warning">{unreadable} cannot be read by this version</span>
          )}
        </span>
      </div>

      <div className="flex min-w-0 flex-col gap-1.5 rounded-2xl border border-hairline bg-card/65 px-4 py-3.5">
        <span className="inline-flex items-center gap-1.5 text-2xs font-medium uppercase tracking-[.06em] text-faint">
          <Activity className="size-3.5 text-muted-foreground" /> Activity
        </span>
        {working > 0 ? (
          <span className="inline-flex items-center gap-2 text-lg font-semibold tracking-tight text-info tabular-nums">
            <WorkingIndicator decorative className="size-3.5 text-current" />
            {working} working
          </span>
        ) : (
          <span className="text-lg font-semibold tracking-tight text-foreground">
            Standing by
          </span>
        )}
        <span className="truncate text-xs text-muted-foreground">
          {working > 0 ? "Active sessions running now" : "No sessions in a turn right now"}
        </span>
      </div>

      <div
        className={cn(
          "flex min-w-0 flex-col gap-1.5 rounded-2xl border px-4 py-3.5",
          asking > 0 ? "border-warning/35 bg-warning/5" : "border-hairline bg-card/65",
        )}
      >
        <span className="inline-flex items-center gap-1.5 text-2xs font-medium uppercase tracking-[.06em] text-faint">
          <CircleAlert className={cn("size-3.5", asking > 0 ? "text-warning" : "text-muted-foreground")} /> Needs you
        </span>
        {needsError ? (
          <span className="truncate text-sm font-semibold text-destructive">Needs you unavailable</span>
        ) : asking > 0 ? (
          <span className="truncate text-lg font-semibold tracking-tight text-warning tabular-nums">
            {trouble ? `${asking}+ needs you` : `${asking} needs you`}
          </span>
        ) : (
          <span className="text-lg font-semibold tracking-tight text-foreground tabular-nums">0</span>
        )}
        <span className="truncate text-xs text-muted-foreground">
          {needsError ? "Retry or check local runtime" : asking > 0 ? "Waiting for your decision" : "All clear right now"}
        </span>
      </div>

      <div className="flex min-w-0 flex-col gap-1.5 rounded-2xl border border-hairline bg-card/65 px-4 py-3.5">
        <span className="inline-flex items-center gap-1.5 text-2xs font-medium uppercase tracking-[.06em] text-faint">
          <Wallet className="size-3.5 text-muted-foreground" /> Spend
        </span>
        <span className="truncate font-mono text-lg font-semibold tracking-tight tabular-nums text-foreground" data-testid="bots-fleet-spend">
          {totalSpend !== null ? `${dollars(totalSpend)} today` : "—"}
        </span>
        <span className="truncate text-xs text-muted-foreground">
          {totalSpend !== null ? "Across all bot sessions" : "Calculating session usage"}
        </span>
      </div>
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
    <Button variant="outline" size="sm" className="rounded-full px-3" onClick={() => showBotsHandoffs()} aria-label={open > 0 ? `Hand-offs, ${open} open` : "Hand-offs"} data-testid="bots-handoffs-open">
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
        <div className="mx-auto w-full max-w-5xl">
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

  const sameNameAsRole = bot.name.trim().toLowerCase() === bot.roleTitle.trim().toLowerCase();
  const roleLineText =
    bot.access === "full"
      ? sameNameAsRole
        ? ""
        : bot.roleTitle
      : sameNameAsRole
        ? accessLabel(bot.access)
        : `${bot.roleTitle} · ${accessLabel(bot.access)}`;

  return (
    <article
      role="listitem"
      className={cn(
        "group flex min-w-0 flex-wrap items-center gap-x-4 gap-y-3 rounded-2xl border px-5 py-4 transition-all",
        bot.paused
          ? "border-hairline bg-card/45 hover:border-hairline-strong hover:bg-card/70"
          : asking > 0
            ? "border-warning/40 bg-card/85 hover:border-warning/60 hover:bg-card"
            : doing?.state === "working"
              ? "border-info/35 bg-card/85 hover:border-info/55 hover:bg-card"
              : "border-hairline bg-card/75 hover:border-hairline-strong hover:bg-card",
      )}
      data-testid="bot-card"
      data-bot={bot.id}
      data-paused={bot.paused ? "true" : "false"}
    >
      <div className="flex min-w-[min(100%,16rem)] flex-1 items-start gap-3.5">
        <button
          type="button"
          onClick={() => openBot(bot.id)}
          aria-label={`Open ${bot.name}`}
          className="mt-0.5 shrink-0 rounded-xl outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
          data-testid="bot-open"
        >
          <BotAvatar botId={bot.id} roleTemplateId={bot.roleTemplateId} size="md" paused={!!bot.paused} />
        </button>

        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1.5">
            <button
              type="button"
              onClick={() => openBot(bot.id)}
              className="flex min-w-0 items-baseline gap-2 rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
            >
              <span className="truncate text-sm font-semibold text-foreground group-hover:underline" title={bot.name}>
                {bot.name}
              </span>
              {roleLineText && (
                <>
                  <span aria-hidden className="text-xs text-hairline-strong">·</span>
                  <span className="truncate text-xs text-muted-foreground" data-testid="bot-role-line">
                    {roleLineText}
                  </span>
                </>
              )}
            </button>

            <StatusPill bot={bot} doing={doing} asking={asking} trouble={trouble} heldCount={heldCount} />
          </div>

          {bot.paused && holding && holding !== "Nothing held" && (
            <p className="mt-1.5 truncate text-xs text-muted-foreground" title={holding} data-testid="bot-paused-held">
              {holding}
            </p>
          )}

          <div className="mt-2 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5 text-xs text-muted-foreground" data-testid="bot-meta">
            <span className="inline-flex min-w-0 items-center gap-1.5 text-foreground/80">
              <RunsOnIcon runsOn={bot.runsOn} className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="truncate">{placeName}</span>
            </span>
            <span aria-hidden className="text-hairline-strong">·</span>
            <button
              type="button"
              onClick={() => openBotInspector(bot.id, "duties")}
              className="inline-flex items-center gap-1 whitespace-nowrap rounded-sm text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
              data-testid="bot-duties-count"
            >
              <CalendarClock className="size-3 shrink-0 text-faint" />
              {botDuties.length === 1 ? "1 duty" : `${botDuties.length} duties`}
            </button>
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
                <span className="whitespace-nowrap font-mono text-xs tabular-nums text-foreground/75" data-testid="bot-spend-today">
                  {dollars(spendToday)} today
                </span>
              </>
            )}
            {lastActive && (
              <>
                <span aria-hidden className="text-hairline-strong">·</span>
                <span className="whitespace-nowrap text-faint" title={lastActive} data-testid="bot-last-active">
                  active {relativeTime(lastActive)}
                </span>
              </>
            )}
          </div>
        </div>
      </div>

      <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5">
        <Button
          variant="secondary"
          size="sm"
          className="rounded-full px-3"
          onClick={() => openBot(bot.id)}
          data-testid="bot-open-chat"
        >
          <MessageSquare /> Open chat
        </Button>
        <WithTooltip label={`Duties for ${bot.name}`}>
          <Button
            variant="ghost"
            size="icon-sm"
            className="rounded-full text-muted-foreground hover:text-foreground"
            aria-label={`Duties for ${bot.name}`}
            onClick={() => openBotInspector(bot.id, "duties")}
          >
            <CalendarClock />
          </Button>
        </WithTooltip>
        <WithTooltip label={`Role & memory for ${bot.name}`}>
          <Button
            variant="ghost"
            size="icon-sm"
            className="rounded-full text-muted-foreground hover:text-foreground"
            aria-label={`Role & memory for ${bot.name}`}
            onClick={() => showBotRoleMemory(bot.id)}
          >
            <FileText />
          </Button>
        </WithTooltip>
        <WithTooltip label={`Set up ${bot.name}`}>
          <Button
            variant="ghost"
            size="icon-sm"
            className="rounded-full text-muted-foreground hover:text-foreground"
            aria-label={`Set up ${bot.name}`}
            onClick={() => openBotInspector(bot.id, "setup")}
            data-testid="bot-setup-open"
          >
            <Settings2 />
          </Button>
        </WithTooltip>
        <span aria-hidden className="mx-1 h-4 w-px bg-hairline" />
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
          className="inline-flex items-center gap-1.5 rounded-full border border-hairline bg-well/80 px-2.5 py-0.5 text-2xs font-medium text-faint"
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
